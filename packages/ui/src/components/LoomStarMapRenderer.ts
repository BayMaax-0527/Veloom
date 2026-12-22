import { t } from "@veloom/shared/I18n.js";
import type {
  LoomStarMapEffectiveTier,
  LoomStarMapGroup,
  LoomStarMapNode,
  LoomStarMapProjection,
} from "../../../shared/src/Types.js";
import { LOOM_ROLE_LABEL } from "./LoomRoleLabels.js";

export const DOC_ROLE_LABEL = LOOM_ROLE_LABEL;

export const GROUP_META: Record<
  LoomStarMapGroup,
  { name: string; light: string; dark: string; tierHint: LoomStarMapEffectiveTier }
> = {
  decision: {
    get name() {
      return t("lc.star.grp.decision");
    },
    light: "#6d4aff",
    dark: "#9b82ff",
    tierHint: "core",
  },
  plan: {
    get name() {
      return t("lc.star.grp.plan");
    },
    light: "#0d9488",
    dark: "#2dd4bf",
    tierHint: "core",
  },
  output: {
    get name() {
      return t("lc.star.grp.output");
    },
    light: "#109469",
    dark: "#34d399",
    tierHint: "core",
  },
  inference: {
    get name() {
      return t("lc.star.grp.inference");
    },
    light: "#3b6fe0",
    dark: "#6fa0ff",
    tierHint: "star",
  },
  conflict: {
    get name() {
      return t("lc.star.grp.conflict");
    },
    light: "#dc3b3b",
    dark: "#f87171",
    tierHint: "star",
  },
  experience: {
    get name() {
      return t("lc.star.grp.experience");
    },
    light: "#c97b18",
    dark: "#fbbf24",
    tierHint: "star",
  },
  doc: {
    get name() {
      return t("lc.star.grp.doc");
    },
    light: "#4f6d9a",
    dark: "#7fa4d8",
    tierHint: "planet",
  },
  evidence: {
    get name() {
      return t("lc.star.grp.evidence");
    },
    light: "#9ca3af",
    dark: "#6b7280",
    tierHint: "satellite",
  },
  comet: {
    get name() {
      return t("lc.star.grp.comet");
    },
    light: "#7c8aa0",
    dark: "#64748b",
    tierHint: "comet",
  },
};

export const TIER_RADIUS: Record<LoomStarMapEffectiveTier, number> = {
  core: 15,
  star: 9.5,
  planet: 6.5,
  satellite: 4.5,
  comet: 5.5,
};

export interface StarMapNodePos {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface StarMapSimState {
  width: number;
  height: number;
  panX: number;
  panY: number;
  zoom: number;
  alpha: number;
  positions: Map<string, StarMapNodePos>;
  hoveredId: string | null;
  draggingId: string | null;
  panning: boolean;
  panStart: { x: number; y: number; ox: number; oy: number };
  dragMoved: boolean;
  lastClickTime: number;
  lastClickId: string | null;
}

export interface StarMapGraphData {
  nodes: LoomStarMapNode[];
  edges: LoomStarMapProjection["edges"];
}

export function createInitialStarMapSimState(): StarMapSimState {
  return {
    width: 800,
    height: 540,
    panX: 0,
    panY: 0,
    zoom: 1,
    alpha: 1,
    positions: new Map<string, StarMapNodePos>(),
    hoveredId: null,
    draggingId: null,
    panning: false,
    panStart: { x: 0, y: 0, ox: 0, oy: 0 },
    dragMoved: false,
    lastClickTime: 0,
    lastClickId: null,
  };
}

export function isDarkMode(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

export function getGroupColor(group: LoomStarMapGroup, dark: boolean): string {
  const meta = GROUP_META[group] ?? GROUP_META.inference;
  return dark ? meta.dark : meta.light;
}

function worldToScreen(sim: StarMapSimState, wx: number, wy: number): { x: number; y: number } {
  return {
    x: wx * sim.zoom + sim.width / 2 + sim.panX,
    y: wy * sim.zoom + sim.height / 2 + sim.panY,
  };
}

export function seedStarMapPositions(
  sim: StarMapSimState,
  nodes: LoomStarMapNode[],
  currentMode: "panorama" | "focus",
  showComets: boolean
): void {
  const nextPos = new Map<string, StarMapNodePos>();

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
    const ringBase = cores.length === 0 ? 155 : 255;
    // Group doc nodes by implicit clue constellation (`clusterId`) so topic circles form naturally
    const clusterGroups = new Map<string, LoomStarMapNode[]>();
    const ungrouped: LoomStarMapNode[] = [];
    for (const n of others) {
      if (n.clusterId) {
        const list = clusterGroups.get(n.clusterId) ?? [];
        list.push(n);
        clusterGroups.set(n.clusterId, list);
      } else {
        ungrouped.push(n);
      }
    }
    const groupEntries = [...clusterGroups.values()];
    groupEntries.forEach((members, gi) => {
      const centerAngle = (gi / Math.max(1, groupEntries.length)) * Math.PI * 2 - Math.PI / 3;
      const centerR = groupEntries.length === 1 && cores.length === 0 ? 0 : ringBase;
      const cx = Math.cos(centerAngle) * centerR;
      const cy = Math.sin(centerAngle) * centerR * 0.72;
      const localR = Math.min(92, 48 + members.length * 8);
      members.forEach((n, mi) => {
        const a = (mi / Math.max(1, members.length)) * Math.PI * 2 + 0.4;
        nextPos.set(n.id, {
          x: cx + Math.cos(a) * localR,
          y: cy + Math.sin(a) * localR * 0.82,
          vx: 0,
          vy: 0,
        });
      });
    });
    ungrouped.forEach((n, i) => {
      const angle = (i / Math.max(1, ungrouped.length)) * Math.PI * 2 + 0.7;
      const ringOffset = ungrouped.length > 36 ? (i % 3) * 42 : 0;
      const r = ringBase + (groupEntries.length > 0 ? 55 : 25) + ringOffset;
      nextPos.set(n.id, { x: Math.cos(angle) * r, y: Math.sin(angle) * r * 0.72, vx: 0, vy: 0 });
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
}

export function stepStarMapPhysics(
  sim: StarMapSimState,
  graph: StarMapGraphData,
  curMode: "panorama" | "focus",
  targetFocusId: string | null
): void {
  if (sim.alpha < 0.004 && !sim.draggingId) return;
  const { nodes, edges } = graph;
  if (nodes.length === 0) return;

  const pos = sim.positions;
  for (const n of nodes) {
    if (!pos.has(n.id)) {
      pos.set(n.id, { x: (Math.random() - 0.5) * 180, y: (Math.random() - 0.5) * 180, vx: 0, vy: 0 });
    }
  }

  // Scale repulsion cleanly so graphs up to 300 docs stay balanced without exploding off-screen
  const densityScale = nodes.length > 48 ? Math.max(0.28, 48 / nodes.length) : 1;
  const repStrength = (curMode === "focus" ? 3800 : 6200) * densityScale;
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

  const restLen = curMode === "focus" ? 96 : 132;
  for (const e of edges) {
    const a = pos.get(e.source);
    const b = pos.get(e.target);
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.sqrt(dx * dx + dy * dy) || 1;
    const isDocLink = e.source.startsWith("doc:") && e.target.startsWith("doc:");
    const targetLen = isDocLink ? 105 : restLen;
    const k = isDocLink ? 0.024 * (e.strength ?? 0.75) : 0.018;
    const force = (dist - targetLen) * k * sim.alpha;
    const fx = (dx / dist) * force;
    const fy = (dy / dist) * force;
    a.vx += fx;
    a.vy += fy;
    b.vx -= fx;
    b.vy -= fy;
  }

  // Gentle intra-constellation cohesion in Panorama mode so linked topic circles stay spatially grouped
  if (curMode === "panorama") {
    const centroids = new Map<string, { sx: number; sy: number; count: number }>();
    for (const n of nodes) {
      if (!n.clusterId) continue;
      const p = pos.get(n.id);
      if (!p) continue;
      const c = centroids.get(n.clusterId) ?? { sx: 0, sy: 0, count: 0 };
      c.sx += p.x;
      c.sy += p.y;
      c.count++;
      centroids.set(n.clusterId, c);
    }
    for (const n of nodes) {
      if (!n.clusterId) continue;
      const c = centroids.get(n.clusterId);
      const p = pos.get(n.id);
      if (!c || c.count < 2 || !p) continue;
      const cx = c.sx / c.count;
      const cy = c.sy / c.count;
      p.vx += (cx - p.x) * 0.007 * sim.alpha;
      p.vy += (cy - p.y) * 0.007 * sim.alpha;
    }
  }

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
      // Linked outer docs float closer to constellations; unlinked docs settle softly on outer orbit
      const hasLinks = (n.docLinkCount ?? 0) > 0;
      const desiredR = hasLinks ? 205 : 270;
      const pull = (desiredR - dist) * (hasLinks ? 0.01 : 0.016) * sim.alpha;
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
}

export function drawStarMapCanvas(
  canvas: HTMLCanvasElement,
  sim: StarMapSimState,
  graph: StarMapGraphData,
  options: {
    mode: "panorama" | "focus";
    selectedNodeId: string | null;
    showComets: boolean;
    /** The live library provides keyboard-operable labels in the DOM. */
    library?: boolean;
    paths?: ReadonlySet<StarMapGraphData["edges"][number]>;
  }
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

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

  const { nodes, edges } = graph;

  // Panorama mode subtle implicit constellation halos (surfaces hidden sub-topics via clue clusters)
  if (!options.library && options.mode === "panorama" && nodes.length > 0) {
    const groups = new Map<string, { title: string; pts: Array<{ x: number; y: number }> }>();
    for (const n of nodes) {
      if (!n.clusterId || !n.clusterTitle) continue;
      const p = sim.positions.get(n.id);
      if (!p) continue;
      const s = worldToScreen(sim, p.x, p.y);
      const g = groups.get(n.clusterId) ?? { title: n.clusterTitle, pts: [] };
      g.pts.push(s);
      groups.set(n.clusterId, g);
    }
    if (groups.size > 0) {
      ctx.save();
      for (const g of groups.values()) {
        if (g.pts.length < 2) continue;
        const cx = g.pts.reduce((sum, pt) => sum + pt.x, 0) / g.pts.length;
        const cy = g.pts.reduce((sum, pt) => sum + pt.y, 0) / g.pts.length;
        let maxR = 44;
        for (const pt of g.pts) {
          const d = Math.hypot(pt.x - cx, pt.y - cy);
          if (d + 36 > maxR) maxR = d + 36;
        }
        ctx.beginPath();
        ctx.arc(cx, cy, maxR, 0, Math.PI * 2);
        ctx.fillStyle = dark ? "rgba(96, 130, 196, 0.055)" : "rgba(59, 111, 224, 0.038)";
        ctx.fill();
        ctx.setLineDash([4, 6]);
        ctx.strokeStyle = dark ? "rgba(127, 164, 216, 0.16)" : "rgba(79, 109, 154, 0.12)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.setLineDash([]);
        if (sim.zoom >= 0.72) {
          ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
          ctx.fillStyle = dark ? "rgba(168, 176, 188, 0.62)" : "rgba(90, 96, 104, 0.64)";
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          const cap = g.title.length > 18 ? `${g.title.slice(0, 17)}…` : g.title;
          ctx.fillText(cap, cx, cy - maxR - 5);
        }
      }
      ctx.restore();
    }
  }

  // Focus mode subtle concentric reference rings
  if (!options.library && options.mode === "focus" && nodes.length > 0) {
    const c = worldToScreen(sim, 0, 0);
    const rings = [
      { r: 105, text: t("lc.star.ring.inferences") },
      { r: 185, text: t("lc.star.ring.adopted") },
      { r: 255, text: t("lc.star.ring.evidence") },
      ...(options.showComets ? [{ r: 325, text: t("lc.star.ring.unadopted") }] : []),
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
      if (!options.library && sim.zoom > 0.62) {
        ctx.fillText(ring.text, c.x, c.y - sr - 6);
      }
    }
    ctx.restore();
  }

  // 1-hop hover spotlight
  const focusHover = sim.hoveredId || (options.library ? options.selectedNodeId : null);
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
    const a = worldToScreen(sim, pa.x, pa.y);
    const b = worldToScreen(sim, pb.x, pb.y);
    const isHi = Boolean(focusHover && (e.source === focusHover || e.target === focusHover));
    const isDim = Boolean(focusHover && !isHi);

    if (options.paths && !isHi && !options.paths.has(e)) continue;
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const cx = mx - dy * 0.08;
    const cy = my + dx * 0.08;

    const isHighTension =
      e.edgeKind === "contradicts" ||
      e.edgeKind === "constrains" ||
      e.edgeKind === "informs" ||
      e.edgeKind === "depends_on";
    const strengthFactor = typeof e.strength === "number" ? Math.max(0.4, Math.min(1, e.strength)) : 0.72;

    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.quadraticCurveTo(cx, cy, b.x, b.y);
    ctx.strokeStyle = isHi
      ? isHighTension
        ? dark
          ? "rgba(251, 191, 36, 0.85)"
          : "rgba(180, 83, 9, 0.78)"
        : edgeHi
      : isDim
        ? edgeDim
        : isHighTension
          ? dark
            ? "rgba(251, 191, 36, 0.30)"
            : "rgba(180, 83, 9, 0.24)"
          : edgeBase;
    ctx.lineWidth = isHi ? 1.8 : Math.max(0.85, strengthFactor * 1.45);
    if (options.library) {
      const counter = e.edgeKind === "contradicts";
      ctx.strokeStyle = isDim
        ? edgeDim
        : counter
          ? dark
            ? "#f4b46b"
            : "#bc651c"
          : isHi
            ? dark
              ? "#93b1e5"
              : "#5c81bb"
            : dark
              ? "#454851"
              : "#cdd4df";
      ctx.lineWidth = isHi ? 1.7 : 1.2;
    }
    if (options.library && (e.edgeKind === "evidenced_by" || e.edgeKind === "constrains"))
      ctx.setLineDash([3, 4]);
    ctx.stroke();

    if (options.library) ctx.setLineDash([]);
    if (isHi && e.relation && !options.library) {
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
  const selectedId = options.selectedNodeId;
  const placedLabels: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const clipCanvasText = (raw: string, maxChars: number): string => {
    const clean = raw.trim();
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
  };
  for (const n of nodes) {
    const p = sim.positions.get(n.id);
    if (!p) continue;
    const s = worldToScreen(sim, p.x, p.y);
    if (options.library) {
      // DOM buttons draw the icon and label. Leave a locator in the canvas
      // under each button, including isolated nodes with no edges.
      ctx.fillStyle = edgeHi;
      ctx.beginPath();
      ctx.arc(s.x, s.y, 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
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
      n.effectiveTier === "core" || n.effectiveTier === "star" || isHovered || isSelected || sim.zoom >= 0.92;
    if (showLabel && !options.library) {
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
          const hit = placedLabels.some((b) => !(lx2 < b.x1 || lx1 > b.x2 || ly + lh < b.y1 || ly > b.y2));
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
}

export function hitTestStarMapNode(
  canvas: HTMLCanvasElement,
  sim: StarMapSimState,
  nodes: LoomStarMapNode[],
  clientX: number,
  clientY: number
): LoomStarMapNode | null {
  const rect = canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;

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
}
