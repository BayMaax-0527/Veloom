import { t } from "@veloom/shared/I18n.js";
import type { StarNode } from "./LoomStarProjection.js";
import {
  createInitialStarMapSimState,
  seedStarMapPositions,
  stepStarMapPhysics,
  type StarMapGraphData,
  type StarMapSimState,
} from "./LoomStarMapRenderer.js";

type Graph = Omit<StarMapGraphData, "nodes"> & { nodes: StarNode[]; focusId: string | null };
type Point = { x: number; y: number };

function components(nodes: StarNode[]) {
  const roots = new Map(nodes.map((n) => [n.id, n.id]));
  function root(k: string): string {
    const p = roots.get(k)!;
    if (p === k) return k;
    const id = root(p);
    roots.set(k, id);
    return id;
  }
  function join(a: string, b: string) {
    if (!roots.has(a) || !roots.has(b)) return false;
    const u = root(a),
      v = root(b);
    if (u === v) return false;
    roots.set(v, u);
    return true;
  }
  return { root, join };
}

// Retain a legible path through each cluster at rest. The actual projection,
// inspector and one-hop highlights always keep the complete set of relations.
export function primaryConnections(graph: Graph, points: Map<string, Point>) {
  const groups = components(graph.nodes);
  const links = new Set<Graph["edges"][number]>();
  const core = new Set(graph.nodes.filter((n) => n.effectiveTier === "core").map((n) => n.id));
  const order = { drives: 0, evidenced_by: 1, parent_of: 4, involves: 2, contradicts: 0 };
  const entries = graph.edges
    .map((e) => {
      const a = points.get(e.source)!,
        b = points.get(e.target)!;
      const direct = core.has(e.source) || core.has(e.target);
      const tier = direct ? 0 : (order[e.edgeKind as keyof typeof order] ?? 5);
      return { e, direct, tier, distance: Math.hypot(b.x - a.x, b.y - a.y) };
    })
    .sort((a, b) => a.tier - b.tier || a.distance - b.distance);
  for (const { e, direct } of entries) {
    const connected = groups.join(e.source, e.target);
    if (connected || direct || e.edgeKind === "contradicts" || e.edgeKind === "constrains") links.add(e);
  }
  return links;
}

// Align each source alongside its own passage rather than scattering citations
// randomly on the perimeter. Independent records retain their own cluster.
function arrange(graph: Graph, sim: StarMapSimState) {
  const { width, height, positions } = sim;
  const { nodes, edges } = graph;
  if (nodes.length > 22 || width < 310 || height < 220) return false;
  const groups = components(nodes);
  for (const e of edges) groups.join(e.source, e.target);
  const sets = new Map<string, StarNode[]>();
  for (const n of nodes) {
    const key = groups.root(n.id);
    if (!sets.has(key)) sets.set(key, []);
    sets.get(key)!.push(n);
  }
  const clusters = [...sets.values()].sort(
    (a, b) =>
      Number(b.some((n) => n.id === graph.focusId)) - Number(a.some((n) => n.id === graph.focusId)) ||
      b.length - a.length
  );
  if (clusters.length > Math.max(2, Math.floor(width / 270)) || (clusters.length > 1 && width < 535))
    return false;
  const weight = (n: number) => Math.sqrt(n) * (n > 5 ? 1.25 : 1);
  const sum = clusters.reduce((s, c) => s + weight(c.length), 0);
  let left = -width / 2;
  for (const items of clusters) {
    const w = (width * weight(items.length)) / sum,
      mid = left + w / 2;
    left += w;
    const place = (node: StarNode, x: number, y: number) => {
      positions.set(node.id, { x: mid + x, y: y - 9, vx: 0, vy: 0 });
    };
    const hub =
      items.find((n) => n.id === graph.focusId) ??
      items.find((n) => n.kind === "task") ??
      items.find((n) => n.kind === "observation") ??
      items.find((n) => n.kind === "document") ??
      items[0];
    const rest = items.filter((n) => n !== hub);
    const rx = Math.min(Math.max(w / 2 - 83, w * 0.23), height * 0.72, 330),
      ry = Math.min(height * 0.35, 200);
    place(hub, 0, 0);
    if (!rest.length) continue;
    if (rest.length === 1) {
      const d = Math.min(w * 0.22, 150);
      place(hub, -d, -26);
      place(rest[0], d, 26);
      continue;
    }
    if (rest.length === 2) {
      const h = Math.min(ry * 0.9, 128),
        d = Math.min(rx * 0.52, 92);
      const pivot = items.find(
        (n) => edges.filter((e) => e.source === n.id || e.target === n.id).length === 2
      );
      const middle = pivot ?? hub;
      const [first, second] = items.filter((n) => n !== middle);
      place(first, -d * 0.66, -h);
      place(middle, d * 0.55, 0);
      place(second, -d * 0.5, h);
      continue;
    }

    const number = (n: StarNode) => Number(n.label.match(/^第\s*(\d+)\s*段/)?.[1] ?? 0);
    const passages = rest.filter((n) => n.kind === "paragraph").sort((a, b) => number(a) - number(b));
    const originals = rest.filter((n) => n.kind === "evidence");
    const outputs = rest.filter((n) => n.kind === "draft" || n.kind === "plan");
    const links = rest.filter((n) => !passages.includes(n) && !originals.includes(n) && !outputs.includes(n));
    if (
      w >= 550 &&
      passages.length >= 2 &&
      passages.length <= 7 &&
      originals.length <= 7 &&
      links.length <= 2 &&
      outputs.length <= 6 &&
      originals.length
    ) {
      const positions = new Map(passages.map((n, i) => [n.id, i]));
      const rank = (n: StarNode) =>
        positions.get(edges.find((e) => e.source === n.id && positions.has(e.target))?.target ?? "") ?? 99;
      originals.sort((a, b) => rank(a) - rank(b));
      const evidenceOnly = !outputs.length && !links.length;
      if (evidenceOnly) place(hub, w * 0.27, 0);
      const arc = (list: StarNode[], x: number, deviation: number) => {
        const extent = Math.min(height / 2 - 61, (list.length - 1) * 74);
        list.forEach((node, i) => {
          const t = list.length === 1 ? 0 : (2 * i) / (list.length - 1) - 1;
          place(node, w * (x + deviation * t * t), t * extent);
        });
      };
      const offset = evidenceOnly ? 0.105 : 0;
      arc(originals, -0.415 + offset, 0.025);
      arc(passages, -0.221 + offset, 0.042);
      arc(outputs, 0.36, -0.09);
      links.forEach((n, i) => place(n, w * 0.065, (i ? 1 : -1) * ry));
      continue;
    }
    if (items.length > 11) return false;
    // Keep the core clear of its surrounding documents and outputs.
    const rank = {
      document: 0,
      paragraph: 1,
      matter: 2,
      plan: 3,
      draft: 4,
      task: 5,
      evidence: 6,
      observation: 7,
    };
    rest.sort((a, b) => rank[a.kind] - rank[b.kind]);
    const x = Math.min(rx, w * 0.36),
      y = Math.min(ry, w * 0.31);
    rest.forEach((n, i) => {
      const a = Math.PI + Math.PI / rest.length + (i * 2 * Math.PI) / rest.length;
      place(n, Math.cos(a) * x, Math.sin(a) * y);
    });
  }
  return true;
}

export const emptyCamera = { zoom: 1, x: 0, y: 0 };
export type Camera = typeof emptyCamera;

// Large groups use the existing physics simulation, settled before painting.
export function starLayout(graph: Graph, width: number, height: number) {
  const sim = createInitialStarMapSimState();
  const mode = graph.focusId ? "focus" : "panorama";
  sim.width = width;
  sim.height = height;
  sim.zoom = 1;
  const arranged = arrange(graph, sim);
  if (!arranged) {
    seedStarMapPositions(sim, graph.nodes, mode, true);
    for (let i = 0; i < 180; i++) stepStarMapPhysics(sim, graph, mode, graph.focusId);
    const all = [...sim.positions.values()];
    const focused = graph.focusId && sim.positions.get(graph.focusId);
    if (!all.length) return sim;
    const ranges = (values: number[]) => {
      const min = Math.min(...values),
        max = Math.max(...values);
      return { middle: (min + max) / 2, extent: Math.max((max - min) / 2, 1) };
    };
    const rx = Math.max(38, width / 2 - 82),
      ry = Math.max(48, height / 2 - 51);
    sim.zoom = 1;
    if (focused) {
      // Preserve the angular order of related records from the simulation.
      // Elliptic orbits give labels room on wide and split-screen displays.
      const groups = [["star"], ["planet"], ["satellite", "comet"]]
        .map((tiers) => graph.nodes.filter((n) => tiers.includes(n.effectiveTier)))
        .filter((nodes) => nodes.length);
      const angle = (id: string) => {
        const p = sim.positions.get(id)!;
        return Math.atan2(p.y, p.x);
      };
      for (const [index, nodes] of groups.entries()) {
        const ratio = (index + 1.35) / (groups.length + 0.35);
        const sorted = nodes.slice().sort((a, b) => angle(a.id) - angle(b.id));
        const diff = sorted.map((n, i) => angle(n.id) - (i * Math.PI * 2) / sorted.length);
        const offset = Math.atan2(
          diff.reduce((s, x) => s + Math.sin(x), 0),
          diff.reduce((s, x) => s + Math.cos(x), 0)
        );
        for (const [i, n] of sorted.entries()) {
          const a = offset + (i * Math.PI * 2) / nodes.length;
          const p = sim.positions.get(n.id)!;
          p.x = rx * ratio * Math.cos(a);
          p.y = ry * ratio * Math.sin(a);
        }
      }
      focused.x = focused.y = 0;
    } else {
      const x = ranges(all.map((p) => p.x)),
        y = ranges(all.map((p) => p.y));
      const sx = rx / x.extent,
        sy = ry / y.extent;
      const uniform = Math.min(sx, sy);
      for (const p of all) {
        p.x = (p.x - x.middle) * Math.min(sx, uniform * 3.5, 2.8);
        p.y = (p.y - y.middle) * Math.min(sy, uniform * 1.14, 2.8);
      }
    }
  }
  const all = [...sim.positions.values()];
  const focused = graph.focusId && sim.positions.get(graph.focusId);
  // Keep neighboring targets independently operable. The inspection panel
  // changes available width and should never cover a selected star.
  for (let pass = 0; pass < 24; pass++) {
    const dist = graph.nodes.length > 36 ? 33 : graph.nodes.length > 20 ? 45 : Math.min(76, height / 5.3);
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++) {
        const a = all[i],
          b = all[j];
        const dx = (b.x - a.x) * sim.zoom,
          dy = (b.y - a.y) * sim.zoom;
        const d = Math.hypot(dx, dy);
        if (d >= dist) continue;
        const scale = (dist - d) / (2 * (d || 1) * sim.zoom);
        if (a !== focused) {
          a.x -= (dx || 0.3) * scale;
          a.y -= (dy || 1) * scale;
        }
        if (b !== focused) {
          b.x += (dx || 0.3) * scale;
          b.y += (dy || 1) * scale;
        }
      }
    for (const p of all) {
      const clamp = (v: number, n: number) => Math.max(-n, Math.min(n, v));
      p.x = clamp(p.x, Math.max(20, width / 2 - 40) / sim.zoom);
      p.y = clamp(p.y, Math.max(20, height / 2 - 35) / sim.zoom);
    }
  }
  return sim;
}

export function zoomAt(camera: Camera, next: number, x = 0, y = 0) {
  const zoom = Math.max(0.45, Math.min(3.5, next)),
    k = zoom / camera.zoom;
  return { zoom, x: x - (x - camera.x) * k, y: y - (y - camera.y) * k };
}

export function screenGraph(
  layout: StarMapSimState,
  camera: Camera,
  hoveredId: string | null,
  dragged: Map<string, { x: number; y: number }>
) {
  const positions = new Map(layout.positions);
  for (const [id, point] of dragged) if (positions.has(id)) positions.set(id, { ...point, vx: 0, vy: 0 });
  return { ...layout, positions, panX: camera.x, panY: camera.y, zoom: layout.zoom * camera.zoom, hoveredId };
}

export function starRadius(node: StarNode, count: number, width: number) {
  if (count > 38 || (width < 485 && count > 14)) return node.effectiveTier === "core" ? 14 : 7;
  if (count > 22 || (width < 640 && count > 11)) return node.effectiveTier === "core" ? 17 : 11;
  if (node.effectiveTier === "core") return 23;
  if (node.kind === "document") return 20;
  if (node.kind === "paragraph" || node.kind === "evidence") return 14;
  return 17;
}

export function nodePositions(nodes: StarNode[], sim: StarMapSimState, spot: string | null) {
  const points = nodes.map((node) => {
    const p = sim.positions.get(node.id)!;
    const radius = starRadius(node, nodes.length, sim.width) * Math.max(0.72, Math.min(1.18, sim.zoom));
    const x = p.x * sim.zoom + sim.width / 2 + sim.panX,
      y = p.y * sim.zoom + sim.height / 2 + sim.panY;
    return { node, x, y, radius };
  });
  type Box = { left: number; right: number; top: number; bottom: number };
  const taken: Box[] = points.map(({ x, y, radius }) => {
    const r = Math.max(15, radius) + 5;
    return { left: x - r, right: x + r, top: y - r, bottom: y + r };
  });
  const rank = ({ node, radius }: (typeof points)[number]) => (node.id === spot ? 1000 : radius);
  const ordered = points
    .slice()
    .sort((a, b) => rank(b) - rank(a))
    .map(({ node, x, y, radius }) => {
      const full =
        node.kind === "paragraph" && !node.masked
          ? node.label
              .replace(/^(第\s*\d+\s*段\s*·\s*)20\d{2}年(?:[一二三四]季度|\d{1,2}月)，/, "$1")
              .replace(/^(第)\s*(\d+)\s*(段)/, "$1$2$3")
          : node.label;
      const sameTitle =
        node.kind === "matter" && nodes.some((n) => n.kind === "document" && n.label === node.label);
      const name = sameTitle ? t("lc.star.followUpPrefix", { name: full.split(" · ").at(-1) ?? "" }) : full;
      const narrow = sim.width < 810 && nodes.length > 8;
      const length =
        node.effectiveTier === "core"
          ? 17
          : node.kind === "paragraph" && nodes.length > 10
            ? narrow
              ? 6
              : 12
            : narrow
              ? 12
              : node.kind === "plan"
                ? 18
                : 16;
      const glyphs = Array.from(name);
      const label = glyphs.length > length ? glyphs.slice(0, length - 1).join("") + "…" : name;
      const w = Math.max(
        39,
        Math.min(
          248,
          Array.from(label).reduce(
            (sum, c) => sum + (/[a-z0-9. ·]/i.test(c) ? 7.3 : node.effectiveTier === "core" ? 14 : 13),
            12
          ),
          sim.width - 16
        )
      );
      const r = Math.max(15, radius);
      const offsets = [
        [0, r + 5],
        [0, -r - 27],
        [w / 2 + r + 7, -9],
        [-w / 2 - r - 7, -9],
        [w * 0.35, r + 7],
        [-w * 0.35, r + 7],
        [w * 0.35, -r - 27],
        [-w * 0.35, -r - 27],
      ];
      let left = -w / 2,
        offset: number | undefined;
      for (const [dx, dy] of offsets) {
        const l = Math.max(5, Math.min(sim.width - w - 5, x + dx - w / 2));
        const area = { left: l, right: l + w, top: y + dy, bottom: y + dy + 21 };
        if (
          area.top < 1 ||
          area.bottom > sim.height - 1 ||
          taken.some(
            (b) =>
              area.left < b.right + 2 && area.right > b.left - 2 && area.bottom > b.top && area.top < b.bottom
          )
        )
          continue;
        taken.push(area);
        offset = dy;
        left = l - x;
        break;
      }
      return {
        node,
        x,
        y,
        radius,
        label,
        w,
        left,
        offset: offset ?? (node.id === spot ? radius + 7 : undefined),
      };
    });
  // Preserve keyboard order while the hover label gets collision priority.
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  return ordered.sort((a, b) => order.get(a.node.id)! - order.get(b.node.id)!);
}
