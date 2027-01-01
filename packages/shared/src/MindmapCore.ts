import { CANVAS_NODE_PATH_LIMIT, CANVAS_SELECTION_LIMIT } from "./WorkspaceTypes.js";

export interface MindMapRef {
  kind: "file" | "loom_note" | "url";
  label: string;
  target: string;
}

export type MindMapLayout = "mind" | "logic" | "catalog" | "org" | "timeline";
export type MindMapEdgeStyle = "curve" | "orthogonal";
export type MindMapNodeTone = "default" | "accent" | "muted";

export interface MindMapTextMark {
  color?: string;
  highlight?: string;
}

export interface MindMapNode {
  id: string;
  label: string;
  parentId: string | null;
  children: string[];
  note?: string;
  branchLabel?: string;
  url?: string;
  filePath?: string;
  image?: string;
  imageName?: string;
  refs?: MindMapRef[];
  collapsed?: boolean;
  marks?: Array<MindMapTextMark | null>;
  tone?: MindMapNodeTone;
}

export interface MindMapLink {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface MindMapFrame {
  id: string;
  name: string;
  ids: string[];
}

export interface MindMapDocument {
  version: 1;
  title: string;
  rootId: string;
  layout: MindMapLayout;
  edgeStyle: MindMapEdgeStyle;
  rainbow: boolean;
  nodes: Record<string, MindMapNode>;
  links: MindMapLink[];
  frames: MindMapFrame[];
  updatedAt: string;
}

export const MINDMAP_LAYOUTS: ReadonlyArray<readonly [MindMapLayout, string]> = [
  ["mind", "思维导图"],
  ["logic", "逻辑结构图"],
  ["catalog", "目录组织图"],
  ["org", "组织结构图"],
  ["timeline", "时间轴"],
];

export const MINDMAP_MAX_TEXT_LENGTH = 120;
export const MINDMAP_MAX_NOTE_LENGTH = 2000;

export function createDefaultMindMap(title = "新思维导图"): MindMapDocument {
  const now = new Date().toISOString();
  return {
    version: 1,
    title,
    rootId: "root",
    layout: "mind",
    edgeStyle: "curve",
    rainbow: true,
    nodes: {
      root: {
        id: "root",
        label: title,
        parentId: null,
        children: ["n-1", "n-2", "n-3"],
        note: "双击节点直接编辑；Tab 新增子主题，Enter 新增同级；支持 5 种布局、彩虹分支、跨节点连线、外框分组与多格式导出。",
      },
      "n-1": {
        id: "n-1",
        label: "1. 收集信息与原始资料",
        parentId: "root",
        children: [],
        note: "关联本地文档、网页链接或图片素材，沉淀上下文背景",
      },
      "n-2": {
        id: "n-2",
        label: "2. 提炼核心结论与异常点",
        parentId: "root",
        children: [],
        note: "按优先级梳理变化项、风险项与待确认问题",
      },
      "n-3": {
        id: "n-3",
        label: "3. 输出结构化交付物",
        parentId: "root",
        children: [],
        note: "一键导出 PNG / PDF / HTML / Markdown，或带入 AI 展开分析",
      },
    },
    links: [],
    frames: [],
    updatedAt: now,
  };
}

function normalizeLayout(raw: unknown): MindMapLayout {
  if (raw === "mind" || raw === "logic" || raw === "catalog" || raw === "org" || raw === "timeline") {
    return raw;
  }
  return "mind";
}

function normalizeEdgeStyle(raw: unknown): MindMapEdgeStyle {
  if (raw === "orthogonal" || raw === "smoothstep") return "orthogonal";
  return "curve";
}

function sanitizeMarks(raw: unknown, length: number): Array<MindMapTextMark | null> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Array<MindMapTextMark | null> = Array.from({ length }, (_, idx) => {
    const item = raw[idx];
    if (!item || typeof item !== "object") return null;
    const rec = item as Record<string, unknown>;
    const color = typeof rec.color === "string" && /^#[\da-f]{6}$/i.test(rec.color) ? rec.color : undefined;
    const highlight =
      typeof rec.highlight === "string" && /^#[\da-f]{6}$/i.test(rec.highlight) ? rec.highlight : undefined;
    return color || highlight ? { color, highlight } : null;
  });
  return out.some(Boolean) ? out : undefined;
}

const UNSAFE_MINDMAP_URL_CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

export function sanitizeMindMapWebUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_MINDMAP_URL_CTRL_RE.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

const SAFE_MINDMAP_IMAGE_DATA_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

export function sanitizeMindMapImageUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_MINDMAP_URL_CTRL_RE.test(trimmed)) return undefined;
  if (SAFE_MINDMAP_IMAGE_DATA_RE.test(trimmed)) return trimmed;
  return sanitizeMindMapWebUrl(trimmed);
}

function sanitizeRefs(raw: unknown): MindMapRef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const seen = new Set<string>();
  const out: MindMapRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const kind = rec.kind === "file" || rec.kind === "loom_note" || rec.kind === "url" ? rec.kind : null;
    const target =
      kind === "url"
        ? (sanitizeMindMapWebUrl(rec.target) ?? "")
        : typeof rec.target === "string"
          ? rec.target.trim()
          : "";
    if (!kind || !target) continue;
    const key = `${kind}:${target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 120) : target;
    out.push({ kind, label, target });
  }
  return out.length > 0 ? out : undefined;
}

export const MIND_MAP_READ_ERROR = "导图未完整读取，原文件已保留";
export const MIND_MAP_BRANCH_ERROR = "分支已删除或失效，请重新选择";

export function validMindMapBranch(doc: MindMapDocument, ids: string[]): boolean {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((id) => typeof id === "string" && id !== doc.rootId && Object.hasOwn(doc.nodes, id))
  );
}

export function parseMindMapJson(raw: string, fallbackTitle = "思维导图"): MindMapDocument {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || (parsed.version !== undefined && parsed.version !== 1))
      throw new Error();

    const layout = normalizeLayout(parsed.layout);
    const edgeStyle = normalizeEdgeStyle(parsed.edgeStyle ?? parsed.stroke);
    const rainbow = typeof parsed.rainbow === "boolean" ? parsed.rainbow : true;
    const updatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString();

    let rootId = "";
    const nodes: Record<string, MindMapNode> = Object.create(null);

    // Support evercalc-next array format: { nodes: [{ id, parent, text, ... }] }
    if (Array.isArray(parsed.nodes) && parsed.nodes.length > 0) {
      const list = parsed.nodes as Array<Record<string, unknown>>;
      for (const item of list) {
        if (!item || typeof item.id !== "string" || !item.id || nodes[item.id]) throw new Error();
        const legacyData =
          item.data && typeof item.data === "object" ? (item.data as Record<string, unknown>) : {};
        if (typeof (item.text ?? item.label ?? legacyData.label) !== "string") throw new Error();
        const note = item.note ?? legacyData.note;
        const label = String(item.text ?? item.label ?? legacyData.label ?? "未命名主题").slice(
          0,
          MINDMAP_MAX_TEXT_LENGTH
        );
        const parentId =
          typeof item.parent === "string"
            ? item.parent
            : typeof item.parentId === "string"
              ? item.parentId
              : null;
        if (parentId === null && !rootId) rootId = item.id;
        const refs = sanitizeRefs(item.refs);
        const legacyUrl = refs?.find((r) => r.kind === "url")?.target;
        const legacyFile = refs?.find((r) => r.kind === "file")?.target;
        nodes[item.id] = {
          id: item.id,
          label,
          parentId,
          children: [],
          note: typeof note === "string" && note ? note : undefined,
          branchLabel:
            typeof item.branchLabel === "string" && item.branchLabel ? item.branchLabel : undefined,
          url: sanitizeMindMapWebUrl(item.url) ?? legacyUrl,
          filePath: typeof item.filePath === "string" && item.filePath ? item.filePath : legacyFile,
          image: sanitizeMindMapImageUrl(item.image),
          imageName: typeof item.imageName === "string" && item.imageName ? item.imageName : undefined,
          refs,
          collapsed: Boolean(item.collapsed),
          marks: sanitizeMarks(item.marks, label.length),
        };
      }
      for (const node of Object.values(nodes)) {
        if (node.parentId && nodes[node.parentId]) {
          nodes[node.parentId].children.push(node.id);
        }
      }
    } else if (
      typeof parsed.rootId === "string" &&
      parsed.nodes &&
      typeof parsed.nodes === "object" &&
      !Array.isArray(parsed.nodes)
    ) {
      rootId = parsed.rootId;
      const rawMap = parsed.nodes as Record<string, Record<string, unknown>>;
      for (const [id, item] of Object.entries(rawMap)) {
        if (
          !id ||
          !item ||
          typeof item !== "object" ||
          Array.isArray(item) ||
          (item.id !== undefined && item.id !== id) ||
          typeof (item.label ?? item.text) !== "string" ||
          (item.children !== undefined && !Array.isArray(item.children))
        )
          throw new Error();
        const label = String(item.label ?? item.text ?? "未命名主题").slice(0, MINDMAP_MAX_TEXT_LENGTH);
        const refs = sanitizeRefs(item.refs);
        // Migrate legacy first file/url ref cleanly if url/filePath absent
        const legacyUrl = refs?.find((r) => r.kind === "url")?.target;
        const legacyFile = refs?.find((r) => r.kind === "file")?.target;
        nodes[id] = {
          id,
          label,
          parentId: typeof item.parentId === "string" ? item.parentId : null,
          children: Array.isArray(item.children) ? item.children.map(String) : [],
          note: typeof item.note === "string" && item.note ? item.note : undefined,
          branchLabel:
            typeof item.branchLabel === "string" && item.branchLabel ? item.branchLabel : undefined,
          url: sanitizeMindMapWebUrl(item.url) ?? legacyUrl,
          filePath: typeof item.filePath === "string" && item.filePath ? item.filePath : legacyFile,
          image: sanitizeMindMapImageUrl(item.image),
          imageName: typeof item.imageName === "string" && item.imageName ? item.imageName : undefined,
          refs,
          collapsed: Boolean(item.collapsed),
          marks: sanitizeMarks(item.marks, label.length),
          tone:
            item.tone === "accent" || item.tone === "muted" || item.tone === "default"
              ? item.tone
              : undefined,
        };
      }
    }

    if (rootId && nodes[rootId]) {
      // Only a complete tree may be edited or used to determine branch boundaries.
      const seen = new Set<string>();
      const queue = [rootId];
      if (nodes[rootId].parentId !== null) throw new Error();
      while (queue.length) {
        const id = queue.pop()!;
        if (seen.has(id)) throw new Error();
        seen.add(id);
        for (const child of nodes[id].children) {
          if (nodes[child]?.parentId !== id) throw new Error();
          queue.push(child);
        }
      }
      if (seen.size !== Object.keys(nodes).length) throw new Error();
      const links: MindMapLink[] = Array.isArray(parsed.links)
        ? (parsed.links as Array<Record<string, unknown>>)
            .filter(
              (l) =>
                l &&
                typeof l.id === "string" &&
                typeof l.from === "string" &&
                typeof l.to === "string" &&
                l.from !== l.to &&
                Boolean(nodes[l.from]) &&
                Boolean(nodes[l.to])
            )
            .map((l) => ({
              id: String(l.id),
              from: String(l.from),
              to: String(l.to),
              label: typeof l.label === "string" && l.label.trim() ? l.label.trim().slice(0, 60) : undefined,
            }))
        : [];

      const frames: MindMapFrame[] = Array.isArray(parsed.frames)
        ? (parsed.frames as Array<Record<string, unknown>>)
            .filter((f) => f && typeof f.id === "string" && Array.isArray(f.ids))
            .map((f) => {
              const rawName =
                typeof f.name === "string" ? f.name : typeof f.label === "string" ? f.label : "";
              return {
                id: String(f.id),
                name: rawName.trim().slice(0, 60),
                ids: Array.from(new Set((f.ids as unknown[]).map(String).filter((id) => Boolean(nodes[id])))),
              };
            })
            .filter((f) => f.ids.length >= 2)
        : [];

      return {
        version: 1,
        title:
          typeof parsed.title === "string" && parsed.title.trim()
            ? parsed.title.trim()
            : nodes[rootId].label || fallbackTitle,
        rootId,
        layout,
        edgeStyle,
        rainbow,
        nodes,
        links,
        frames,
        updatedAt,
      };
    }
  } catch {
    // Never substitute an editable example for an existing document.
  }
  throw new Error(MIND_MAP_READ_ERROR);
}

export function reviseMindMapText(node: MindMapNode, nextText: string): MindMapNode {
  const before = node.label;
  const old = node.marks;
  if (!old?.length) return { ...node, label: nextText };
  let start = 0;
  let suffix = 0;
  while (start < Math.min(before.length, nextText.length) && before[start] === nextText[start]) {
    start += 1;
  }
  while (
    suffix < Math.min(before.length, nextText.length) - start &&
    before[before.length - suffix - 1] === nextText[nextText.length - suffix - 1]
  ) {
    suffix += 1;
  }
  const marks = Array.from({ length: nextText.length }, (_, i) => {
    if (i < start) return old[i] ?? null;
    if (i >= nextText.length - suffix) return old[i - nextText.length + before.length] ?? null;
    return old[Math.max(0, start - 1)] ?? null;
  });
  return { ...node, label: nextText, marks: marks.some(Boolean) ? marks : undefined };
}

export function collectBranchIds(doc: MindMapDocument, startIds: string[]): Set<string> {
  const result = new Set<string>();
  const queue = [...startIds];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (result.has(id) || !doc.nodes[id]) continue;
    result.add(id);
    for (const cid of doc.nodes[id].children ?? []) {
      if (doc.nodes[cid]) queue.push(cid);
    }
  }
  return result;
}

export function countDescendants(doc: MindMapDocument, nodeId: string): number {
  const branch = collectBranchIds(doc, [nodeId]);
  return Math.max(0, branch.size - 1);
}

export function getNodePathLabels(doc: MindMapDocument, nodeId: string): string[] {
  const path: string[] = [];
  const visited = new Set<string>();
  let cur: MindMapNode | undefined = doc.nodes[nodeId];
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    path.unshift(cur.label);
    cur = cur.parentId ? doc.nodes[cur.parentId] : undefined;
  }
  return path;
}

export interface MindMapPlaybookOptions {
  includeImageData?: boolean;
  formatImageMarker?: (node: MindMapNode) => string | null;
}

export function serializeMindMapToPlaybook(
  doc: MindMapDocument,
  startNodeIdOrIds?: string | string[],
  includeImageDataOrOptions: boolean | MindMapPlaybookOptions = false
): string {
  const opts: MindMapPlaybookOptions =
    typeof includeImageDataOrOptions === "boolean"
      ? { includeImageData: includeImageDataOrOptions }
      : includeImageDataOrOptions;
  const includeImageData = Boolean(opts.includeImageData);
  const root = doc.nodes[doc.rootId];
  if (!root) return "";
  const startList = typeof startNodeIdOrIds === "string" ? [startNodeIdOrIds] : startNodeIdOrIds;
  if (startList && (!startList.length || startList.some((id) => !Object.hasOwn(doc.nodes, id)))) return "";
  const isScoped = startList && !startList.includes(doc.rootId);
  const lines: string[] = isScoped ? [] : [`# ${root.label}`, ""];
  const visited = new Set<string>();

  function visit(nodeId: string, depth: number) {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const n = doc.nodes[nodeId];
    if (!n) return;
    const indent = "  ".repeat(depth);
    lines.push(`${indent}- ${n.label.replace(/[\r\n]+/g, " ")}`);
    if (n.note?.trim()) {
      lines.push(`${indent}  - 批注：${n.note.trim().replace(/\r?\n/g, `\n${indent}    `)}`);
    }
    if (n.branchLabel?.trim()) {
      lines.push(`${indent}  - 分支线文字：${n.branchLabel.trim()}`);
    }
    const safeNodeUrl = sanitizeMindMapWebUrl(n.url);
    if (safeNodeUrl) {
      lines.push(`${indent}  - 网页链接：<${safeNodeUrl}>`);
    }
    if (n.filePath?.trim()) {
      lines.push(`${indent}  - 本地文件：\`${n.filePath.trim()}\``);
    }
    if (n.image) {
      const customMarker = opts.formatImageMarker?.(n);
      if (customMarker) {
        lines.push(`${indent}  - ${customMarker}`);
      } else {
        const alt = (n.imageName || "节点图片").replace(/[[\]]/g, "");
        const safeImage = sanitizeMindMapImageUrl(n.image);
        lines.push(
          includeImageData && safeImage ? `${indent}  - ![${alt}](${safeImage})` : `${indent}  - 图片：${alt}`
        );
      }
    }
    for (const ref of n.refs ?? []) {
      if (ref.target === n.url || ref.target === n.filePath) continue;
      const kindLabel = ref.kind === "file" ? "文件" : ref.kind === "loom_note" ? "脉络文档" : "链接";
      lines.push(`${indent}  - 引用[${kindLabel}]：${ref.label || ref.target} (${ref.target})`);
    }
    for (const childId of n.children ?? []) {
      visit(childId, depth + 1);
    }
  }

  if (isScoped) {
    const startSet = new Set(startList);
    for (const id of startList) {
      let parent = doc.nodes[id]?.parentId ?? null;
      let covered = false;
      while (parent) {
        if (startSet.has(parent)) {
          covered = true;
          break;
        }
        parent = doc.nodes[parent]?.parentId ?? null;
      }
      if (!covered) visit(id, 0);
    }
  } else {
    if (root.note || root.url || root.filePath || root.image || root.refs?.length) {
      visit(root.id, 0);
    } else {
      for (const childId of root.children ?? []) {
        visit(childId, 0);
      }
    }
  }

  const visibleLinks = isScoped
    ? doc.links.filter((l) => visited.has(l.from) && visited.has(l.to))
    : doc.links;
  if (visibleLinks.length > 0) {
    lines.push("", "## 跨节点连接", "");
    for (const l of visibleLinks) {
      const fromText = doc.nodes[l.from]?.label ?? l.from;
      const toText = doc.nodes[l.to]?.label ?? l.to;
      lines.push(`- ${fromText} → ${toText}${l.label ? `：${l.label}` : ""}`);
    }
  }

  const visibleFrames = isScoped
    ? doc.frames.filter((f) => f.ids.every((id) => visited.has(id)))
    : doc.frames;
  if (visibleFrames.length > 0) {
    lines.push("", "## 外框分组", "");
    for (const f of visibleFrames) {
      const names = f.ids.map((id) => doc.nodes[id]?.label ?? id).join("、");
      lines.push(`- ${f.name ? `${f.name}：` : ""}${names}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function clampUtf16(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 1) return value.slice(0, maxLen).replace(/[\uD800-\uDBFF]$/, "");
  return value.slice(0, maxLen - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

// Only the background canvas preview has a size limit. Saving, exporting,
// and explicitly sending a branch still use the complete document.
export function mindMapCanvasAnchor(doc: MindMapDocument, nodeId: string, selected: string[]) {
  const path = getNodePathLabels(doc, nodeId).map((label) => clampUtf16(label, 256));
  const nodePath =
    path.length <= CANVAS_NODE_PATH_LIMIT ? path : [path[0], "…", ...path.slice(2 - CANVAS_NODE_PATH_LIMIT)];
  const safeNodeId = nodeId.length <= 256 ? nodeId : undefined;
  const full = serializeMindMapToPlaybook(doc, selected);
  if (full.length <= CANVAS_SELECTION_LIMIT) return { nodeId: safeNodeId, nodePath, summary: full };
  const limit = CANVAS_SELECTION_LIMIT - 2;
  const lastLine = full.lastIndexOf("\n", limit);
  const end = lastLine > limit / 2 ? lastLine : limit;
  const prefix = full.slice(0, end).replace(/[\uD800-\uDBFF]$/, "");
  return { nodeId: safeNodeId, nodePath, summary: prefix + "\n…" };
}
