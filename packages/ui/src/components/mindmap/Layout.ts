import { t, type I18nKey } from "@veloom/shared/I18n.js";
import type { MindMapDocument, MindMapEdgeStyle, MindMapNode } from "@veloom/shared/Mindmap.js";

export interface MindMapBranchStyle {
  /** Tag text color CSS token (branch lines, borders, depth-1 title, note icons) */
  ink: string;
  /** Tag background color CSS token (node fills & note icon fills) */
  bg: string;
  /** Tag border CSS token (softer secondary borders) */
  border: string;
  /** Static Light-mode hex values for standalone SVG / PNG / PDF export */
  exportInk: string;
  exportBg: string;
  exportBorder: string;
}

export const BRANCH_STYLES: readonly MindMapBranchStyle[] = [
  {
    ink: "var(--vl-loomi-blue-ink)",
    bg: "var(--vl-loomi-blue-soft)",
    border: "var(--vl-loomi-blue-border)",
    exportInk: "#3565d6",
    exportBg: "#ebf1fd",
    exportBorder: "#b9ccf6",
  },
  {
    ink: "var(--vl-loomi-green-ink)",
    bg: "var(--vl-loomi-green-soft)",
    border: "var(--vl-loomi-green-border)",
    exportInk: "#15803d",
    exportBg: "#e6faed",
    exportBorder: "#a9dfb9",
  },
  {
    ink: "var(--vl-loomi-red-ink)",
    bg: "var(--vl-loomi-red-soft)",
    border: "var(--vl-loomi-red-border)",
    exportInk: "#c81e1e",
    exportBg: "#faebeb",
    exportBorder: "#ecb8b8",
  },
  {
    ink: "var(--vl-loomi-purple-ink)",
    bg: "var(--vl-loomi-purple-soft)",
    border: "var(--vl-loomi-purple-border)",
    exportInk: "#6d28d9",
    exportBg: "#f0eafb",
    exportBorder: "#ccb6f3",
  },
  {
    ink: "var(--vl-loomi-amber-ink)",
    bg: "var(--vl-loomi-amber-soft)",
    border: "var(--vl-loomi-amber-border)",
    exportInk: "#874507",
    exportBg: "#fef5e7",
    exportBorder: "#f3d3a5",
  },
  {
    ink: "var(--vl-loomi-teal-ink)",
    bg: "var(--vl-loomi-teal-soft)",
    border: "var(--vl-loomi-teal-border)",
    exportInk: "#0f766e",
    exportBg: "#e7f1f0",
    exportBorder: "#a7d5d0",
  },
] as const;

const MONO_BRANCH_STYLE: MindMapBranchStyle = {
  ink: "var(--vl-ink-2)",
  bg: "var(--vl-subtle)",
  border: "var(--vl-border-strong)",
  exportInk: "#61666b",
  exportBg: "#f5f6f7",
  exportBorder: "#cfd3d6",
};

// Preserve the chosen foreground and the stored highlight. Resolve a contrasting
// backing only at paint time, identically for the canvas and SVG-based exports.
function luminance(hex: string): number | null {
  const short = /^#([0-9a-f]{3})$/i.exec(hex);
  const full = short
    ? `${short[1]![0]}${short[1]![0]}${short[1]![1]}${short[1]![1]}${short[1]![2]}${short[1]![2]}`
    : /^#([0-9a-f]{6})$/i.exec(hex)?.[1];
  if (!full) return null;
  const channels = full.match(/../g)!.map((part) => {
    const v = Number.parseInt(part, 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}
export function labelBacking(root: boolean, color?: string, highlight?: string) {
  if (!color || (!root && !highlight)) return highlight;
  const ink = luminance(color);
  if (ink === null) return highlight;
  if (highlight) {
    const surface = luminance(highlight);
    if (surface !== null && (Math.max(ink, surface) + 0.05) / (Math.min(ink, surface) + 0.05) >= 4.5)
      return highlight;
  }
  return 1.05 / (ink + 0.05) >= 4.5 ? "#ffffff" : "#000000";
}

export const BRANCH_PALETTE = ["#3565d6", "#15803d", "#c81e1e", "#6d28d9", "#874507", "#0f766e"] as const;

export const MINDMAP_INK_COLORS: ReadonlyArray<readonly [I18nKey, string]> = [
  ["ms.mm.color.default", ""],
  ["ms.mm.color.crimson", "#c81e1e"],
  ["ms.mm.color.amber", "#874507"],
  ["ms.mm.color.forest", "#15803d"],
  ["ms.mm.color.blue", "#3565d6"],
  ["ms.mm.color.purple", "#6d28d9"],
];

export const MINDMAP_HIGHLIGHTS: ReadonlyArray<readonly [I18nKey, string]> = [
  ["ms.mm.highlight.none", ""],
  ["ms.mm.highlight.yellow", "#ffedaa"],
  ["ms.mm.highlight.orange", "#ffcfad"],
  ["ms.mm.highlight.green", "#c2e7cd"],
  ["ms.mm.highlight.blue", "#c5dffb"],
  ["ms.mm.highlight.purple", "#e3d2f2"],
];

export type LayoutDirection = "left" | "right" | "up" | "down" | "catalog" | "timeline";

export interface MindMapBox {
  node: MindMapNode;
  depth: number;
  branch: number;
  index: number;
  w: number;
  h: number;
  x: number;
  y: number;
  spanX: number;
  spanY: number;
  direction: LayoutDirection;
  count: number;
  kids: MindMapBox[];
}

export interface MindMapBranchEdge {
  id: string;
  p: MindMapBox;
  b: MindMapBox;
  dir: LayoutDirection;
}

export interface MindMapTimelineDecoration {
  id: string;
  x: number;
  y: number;
  branch: number;
}

export interface MindMapGeometry {
  boxes: Map<string, MindMapBox>;
  branches: MindMapBranchEdge[];
  decorations: MindMapTimelineDecoration[];
  root: MindMapBox;
}

let cachedMeasureCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (cachedMeasureCtx !== undefined) return cachedMeasureCtx;
  if (typeof document === "undefined") {
    cachedMeasureCtx = null;
    return null;
  }
  cachedMeasureCtx = document.createElement("canvas").getContext("2d");
  return cachedMeasureCtx;
}

function measureTextWidth(text: string, font: string): number {
  const ctx = getMeasureCtx();
  if (!ctx) return Math.ceil(text.length * 14);
  ctx.font = font;
  return Math.ceil(ctx.measureText(text).width);
}

function measureNodeBox(node: MindMapNode, depth: number): { w: number; h: number } {
  const font =
    (depth === 0 ? "600 19px" : depth === 1 ? "600 15px" : "400 13.5px") +
    " -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
  const minW = depth === 0 ? 164 : depth === 1 ? 128 : 118;
  const maxW = 256;
  const padding = depth === 0 ? 44 : 34;
  const fileRefTargets = new Set<string>();
  if (node.filePath) fileRefTargets.add(node.filePath);
  for (const ref of node.refs ?? []) {
    if (ref.kind !== "url" && ref.target) fileRefTargets.add(ref.target);
  }
  const hasFileBadge = fileRefTargets.size > 0;
  const hasUrlBadge = Boolean(node.url);
  const badgeExtraWidth = (hasFileBadge ? (fileRefTargets.size > 1 ? 30 : 20) : 0) + (hasUrlBadge ? 20 : 0);
  const textWidth = measureTextWidth(node.label || t("ms.mm.newTopic"), font) + badgeExtraWidth;
  const lines = Math.max(1, Math.ceil(textWidth / Math.max(80, maxW - padding)));

  return {
    w: Math.max(minW, Math.min(maxW, textWidth + padding), node.image ? 148 : 0),
    h: (depth === 0 ? 54 : depth === 1 ? 44 : 35) + (lines - 1) * 21 + (node.image ? 72 : 0),
  };
}

export function layoutMindMap(doc: MindMapDocument): MindMapGeometry {
  const rootNode = doc.nodes[doc.rootId] ?? Object.values(doc.nodes)[0];
  const boxes = new Map<string, MindMapBox>();
  const branches: MindMapBranchEdge[] = [];
  const decorations: MindMapTimelineDecoration[] = [];

  function measure(node: MindMapNode, depth: number, branch: number, index: number): MindMapBox {
    const rawKids = (node.children ?? []).map((id) => doc.nodes[id]).filter(Boolean);
    const visibleKids = node.collapsed ? [] : rawKids;
    const size = measureNodeBox(node, depth);
    const b: MindMapBox = {
      ...size,
      node,
      depth,
      branch,
      index,
      x: 0,
      y: 0,
      spanX: size.w,
      spanY: size.h,
      direction: "right",
      count: rawKids.length,
      kids: [],
    };
    boxes.set(node.id, b);
    b.kids = visibleKids.map((child, i) => measure(child, depth + 1, depth === 0 ? i : branch, i));
    b.spanY = Math.max(
      b.h,
      b.kids.reduce((sum, c) => sum + c.spanY, 0) + Math.max(0, b.kids.length - 1) * 28
    );
    b.spanX = Math.max(
      b.w,
      b.kids.reduce((sum, c) => sum + c.spanX, 0) + Math.max(0, b.kids.length - 1) * 26
    );
    return b;
  }

  const root = measure(rootNode, 0, 0, 0);

  function place(b: MindMapBox, x: number, y: number, dir: LayoutDirection) {
    b.x = x;
    b.y = y;
    b.direction = dir;
  }

  function link(p: MindMapBox, b: MindMapBox, dir: LayoutDirection) {
    branches.push({ id: `${p.node.id}:${b.node.id}`, p, b, dir });
  }

  function lateral(parent: MindMapBox, kids: MindMapBox[], sign: 1 | -1) {
    const gap = parent.depth === 0 ? 64 : 28;
    const total = kids.reduce((sum, c) => sum + c.spanY, 0) + Math.max(0, kids.length - 1) * gap;
    let y = parent.y - total / 2;
    for (const b of kids) {
      const dir: LayoutDirection = sign > 0 ? "right" : "left";
      place(b, parent.x + sign * (parent.w / 2 + b.w / 2 + (parent.depth ? 66 : 84)), y + b.spanY / 2, dir);
      link(parent, b, dir);
      lateral(b, b.kids, sign);
      y += b.spanY + gap;
    }
  }

  function descend(parent: MindMapBox, kids: MindMapBox[], sign: 1 | -1) {
    const total = kids.reduce((sum, c) => sum + c.spanX, 0) + Math.max(0, kids.length - 1) * 26;
    let x = parent.x - total / 2;
    for (const b of kids) {
      const dir: LayoutDirection = sign > 0 ? "down" : "up";
      place(b, x + b.spanX / 2, parent.y + sign * (parent.h / 2 + b.h / 2 + 62), dir);
      link(parent, b, dir);
      descend(b, b.kids, sign);
      x += b.spanX + 26;
    }
  }

  if (doc.layout === "mind") {
    lateral(
      root,
      root.kids.filter((_, i) => i % 2 === 0),
      1
    );
    lateral(
      root,
      root.kids.filter((_, i) => i % 2 !== 0),
      -1
    );
  } else if (doc.layout === "logic") {
    lateral(root, root.kids, 1);
  } else if (doc.layout === "org") {
    root.direction = "down";
    descend(root, root.kids, 1);
  } else if (doc.layout === "catalog") {
    const widths = root.kids.map((parent) => {
      const subtree: number[] = [];
      function collect(b: MindMapBox) {
        subtree.push(b.w + (b.depth - 1) * 28);
        b.kids.forEach(collect);
      }
      collect(parent);
      return Math.max(...subtree) + 46;
    });
    let left = -widths.reduce((sum, w) => sum + w, 0) / 2;
    root.direction = "down";
    root.kids.forEach((p, i) => {
      const start = left + 12;
      place(p, start + p.w / 2, root.h / 2 + 68 + p.h / 2, "down");
      link(root, p, "down");
      let top = p.y + p.h / 2 + 22;
      function list(parent: MindMapBox) {
        for (const b of parent.kids) {
          place(b, start + (b.depth - 1) * 28 + b.w / 2, top + b.h / 2, "catalog");
          top += b.h + 18;
          link(parent, b, "catalog");
          list(b);
        }
      }
      list(p);
      left += widths[i];
    });
  } else {
    // timeline: alternating above / below central horizontal spine
    const rightEdge = [-root.w / 2, -root.w / 2];
    let previousX = root.w / 2;
    root.kids.forEach((b, i) => {
      const side = i % 2;
      const sign: 1 | -1 = side === 0 ? -1 : 1;
      const x = Math.max(previousX + 82, rightEdge[side] + 36 + b.spanX / 2);
      place(b, x, sign * (52 + b.h / 2), sign < 0 ? "up" : "down");
      link(root, b, "timeline");
      decorations.push({
        id: b.node.id,
        x,
        y: b.y - (sign * b.h) / 2,
        branch: b.branch,
      });
      descend(b, b.kids, sign);
      rightEdge[side] = x + b.spanX / 2;
      previousX = x;
    });
  }

  return { boxes, branches, decorations, root };
}

export function branchPath(edge: MindMapBranchEdge, style: MindMapEdgeStyle): string {
  const { p, b, dir } = edge;
  if (dir === "timeline") {
    return `M${b.x},0 V${b.y - (Math.sign(b.y) * b.h) / 2}`;
  }
  if (dir === "catalog") {
    const x = p.x - p.w / 2 + 13;
    const y = p.y + p.h / 2;
    const tx = b.x - b.w / 2;
    const ty = b.y;
    return style === "orthogonal"
      ? `M${x},${y} V${ty} H${tx}`
      : `M${x},${y} V${ty - 9} Q${x},${ty} ${x + 9},${ty} H${tx}`;
  }
  const horizontal = dir === "right" || dir === "left";
  const sign = dir === "right" || dir === "down" ? 1 : -1;
  const x = p.x + (horizontal ? (sign * p.w) / 2 : 0);
  const y = p.y + (horizontal ? 0 : (sign * p.h) / 2);
  const tx = b.x - (horizontal ? (sign * b.w) / 2 : 0);
  const ty = b.y - (horizontal ? 0 : (sign * b.h) / 2);
  const mx = (x + tx) / 2;
  const my = (y + ty) / 2;
  if (style === "orthogonal") {
    return horizontal ? `M${x},${y} H${mx} V${ty} H${tx}` : `M${x},${y} V${my} H${tx} V${ty}`;
  }
  return horizontal
    ? `M${x},${y} C${mx},${y} ${mx},${ty} ${tx},${ty}`
    : `M${x},${y} C${x},${my} ${tx},${my} ${tx},${ty}`;
}

export function crossPath(
  a: Pick<MindMapBox, "x" | "y" | "w" | "h">,
  b: Pick<MindMapBox, "x" | "y" | "w" | "h">,
  style: MindMapEdgeStyle
): string {
  const outer = a.x < 0 && b.x < 0 ? -1 : a.x > 0 && b.x > 0 ? 1 : 0;
  if (outer && Math.abs(a.y - b.y) > 65) {
    const sx = a.x + (outer * a.w) / 2;
    const tx = b.x + (outer * b.w) / 2;
    const outside = (outer < 0 ? Math.min(sx, tx) : Math.max(sx, tx)) + outer * 44;
    return style === "curve"
      ? `M${sx},${a.y} C${outside},${a.y} ${outside},${b.y} ${tx},${b.y}`
      : `M${sx},${a.y} H${outside} V${b.y} H${tx}`;
  }
  const sign = b.x >= a.x ? 1 : -1;
  const sx = a.x + (sign * a.w) / 2;
  const tx = b.x - (sign * b.w) / 2;
  const lane = Math.min(a.y - a.h / 2, b.y - b.h / 2) - 48;
  return style === "curve"
    ? `M${sx},${a.y} C${sx + sign * 48},${lane} ${tx - sign * 48},${lane} ${tx},${b.y}`
    : `M${sx},${a.y} h${sign * 20} V${lane} H${tx - sign * 20} V${b.y} H${tx}`;
}

export function frameBounds(
  ids: string[],
  boxes: Map<string, MindMapBox>
): { x: number; y: number; w: number; h: number } | null {
  const items = ids.map((id) => boxes.get(id)).filter((v): v is MindMapBox => Boolean(v));
  if (items.length === 0) return null;
  const l = Math.min(...items.map((b) => b.x - b.w / 2));
  const r = Math.max(...items.map((b) => b.x + b.w / 2));
  const t = Math.min(...items.map((b) => b.y - b.h / 2));
  const d = Math.max(...items.map((b) => b.y + b.h / 2));
  return { x: l, y: t, w: r - l, h: d - t };
}

export function pathMidpoint(d: string): { x: number; y: number } {
  if (typeof document === "undefined") return { x: 0, y: 0 };
  try {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    const len = path.getTotalLength();
    const pt = path.getPointAtLength(len / 2);
    return { x: pt.x, y: pt.y };
  } catch {
    return { x: 0, y: 0 };
  }
}

export function branchStyle(doc: MindMapDocument, branchIndex: number): MindMapBranchStyle {
  if (!doc.rainbow) return MONO_BRANCH_STYLE;
  const idx = ((branchIndex % BRANCH_STYLES.length) + BRANCH_STYLES.length) % BRANCH_STYLES.length;
  return BRANCH_STYLES[idx]!;
}

export function branchColor(doc: MindMapDocument, branchIndex: number): string {
  return branchStyle(doc, branchIndex).ink;
}
