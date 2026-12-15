import {
  MINDMAP_MAX_NOTE_LENGTH,
  MINDMAP_MAX_TEXT_LENGTH,
  parseMindMapJson,
  type MindMapDocument,
  type MindMapEdgeStyle,
  type MindMapFrame,
  type MindMapLayout,
  type MindMapLink,
  type MindMapNode,
} from "./Mindmap.js";

export interface MindMapTreeBranchInput {
  id?: string;
  label: string;
  note?: string;
  branchLabel?: string;
  url?: string;
  filePath?: string;
  collapsed?: boolean;
  children?: MindMapTreeBranchInput[];
}

export interface MindMapGenerationInput {
  title: string;
  rootNote?: string;
  layout?: MindMapLayout;
  edgeStyle?: MindMapEdgeStyle;
  rainbow?: boolean;
  branches?: MindMapTreeBranchInput[];
  markdown?: string;
  nodes?: unknown;
  links?: Array<{ from: string; to: string; label?: string }>;
  frames?: Array<{ name: string; ids: string[] }>;
}

function parseMarkdownOutlineToBranches(markdown: string): MindMapTreeBranchInput[] {
  const lines = markdown.split(/\r?\n/);
  const roots: MindMapTreeBranchInput[] = [];
  const stack: Array<{ depth: number; node: MindMapTreeBranchInput }> = [];

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    const headingMatch = /^(#{2,6})\s+(.+)$/.exec(rawLine.trim());
    if (headingMatch) {
      const depth = headingMatch[1]!.length - 2;
      const label = headingMatch[2]!.trim().slice(0, MINDMAP_MAX_TEXT_LENGTH);
      if (!label) continue;
      const node: MindMapTreeBranchInput = { label, children: [] };
      while (stack.length > 0 && stack[stack.length - 1]!.depth >= depth) stack.pop();
      if (stack.length === 0) roots.push(node);
      else {
        stack[stack.length - 1]!.node.children = stack[stack.length - 1]!.node.children ?? [];
        stack[stack.length - 1]!.node.children!.push(node);
      }
      stack.push({ depth, node });
      continue;
    }

    const bulletMatch = /^(\s*)(?:[-*+]|\d+\.)\s+(.+)$/.exec(rawLine);
    if (bulletMatch) {
      const indentSpaces = bulletMatch[1]!.replace(/\t/g, "  ").length;
      const depth = 10 + Math.floor(indentSpaces / 2);
      const label = bulletMatch[2]!.trim().slice(0, MINDMAP_MAX_TEXT_LENGTH);
      if (!label) continue;
      const node: MindMapTreeBranchInput = { label, children: [] };
      while (stack.length > 0 && stack[stack.length - 1]!.depth >= depth) stack.pop();
      if (stack.length === 0) roots.push(node);
      else {
        stack[stack.length - 1]!.node.children = stack[stack.length - 1]!.node.children ?? [];
        stack[stack.length - 1]!.node.children!.push(node);
      }
      stack.push({ depth, node });
    }
  }
  return roots;
}

export function buildMindMapDocument(input: MindMapGenerationInput): MindMapDocument {
  const title = (input.title || "思维导图").trim().slice(0, MINDMAP_MAX_TEXT_LENGTH) || "思维导图";
  const hasExplicitNodes = Array.isArray(input.nodes)
    ? input.nodes.length > 0
    : Boolean(
        input.nodes &&
          typeof input.nodes === "object" &&
          Object.keys(input.nodes as Record<string, unknown>).length > 0
      );
  if (hasExplicitNodes) {
    const normalizedLinks = (input.links ?? []).map((l, idx) => ({
      id: (l as { id?: string }).id || `link-${idx + 1}`,
      from: l.from,
      to: l.to,
      ...(l.label?.trim() ? { label: l.label.trim().slice(0, 60) } : {}),
    }));
    const normalizedFrames = (input.frames ?? []).map((f, idx) => ({
      id: (f as { id?: string }).id || `frame-${idx + 1}`,
      name: String(f.name ?? "")
        .trim()
        .slice(0, 60),
      ids: Array.isArray(f.ids) ? f.ids : [],
    }));
    return parseMindMapJson(
      JSON.stringify({
        version: 1,
        title,
        rootId: "root",
        layout: input.layout ?? "mind",
        edgeStyle: input.edgeStyle ?? "curve",
        rainbow: input.rainbow ?? true,
        nodes: input.nodes,
        links: normalizedLinks,
        frames: normalizedFrames,
      }),
      title
    );
  }

  const branches =
    Array.isArray(input.branches) && input.branches.length > 0
      ? input.branches
      : typeof input.markdown === "string" && input.markdown.trim()
        ? parseMarkdownOutlineToBranches(input.markdown)
        : [];

  const nodes: Record<string, MindMapNode> = {
    root: {
      id: "root",
      label: title,
      parentId: null,
      children: [],
      ...(input.rootNote?.trim() ? { note: input.rootNote.trim().slice(0, MINDMAP_MAX_NOTE_LENGTH) } : {}),
    },
  };

  let seq = 0;
  const attachBranch = (branch: MindMapTreeBranchInput, parentId: string): void => {
    const label = String(branch.label ?? "")
      .trim()
      .slice(0, MINDMAP_MAX_TEXT_LENGTH);
    if (!label) return;
    let id =
      typeof branch.id === "string" && branch.id.trim() && branch.id !== "root"
        ? branch.id.trim()
        : "n-" + ++seq;
    while (nodes[id]) id = "n-" + ++seq;
    nodes[id] = {
      id,
      label,
      parentId,
      children: [],
      ...(branch.note?.trim() ? { note: branch.note.trim().slice(0, MINDMAP_MAX_NOTE_LENGTH) } : {}),
      ...(branch.branchLabel?.trim() ? { branchLabel: branch.branchLabel.trim().slice(0, 60) } : {}),
      ...(branch.url?.trim() ? { url: branch.url.trim() } : {}),
      ...(branch.filePath?.trim() ? { filePath: branch.filePath.trim() } : {}),
      ...(branch.collapsed ? { collapsed: true } : {}),
    };
    nodes[parentId]!.children.push(id);
    for (const child of branch.children ?? []) {
      attachBranch(child, id);
    }
  };

  for (const b of branches) attachBranch(b, "root");

  const links: MindMapLink[] = (input.links ?? [])
    .filter((l) => l && l.from && l.to && l.from !== l.to && nodes[l.from] && nodes[l.to])
    .map((l, idx) => ({
      id: "link-" + (idx + 1),
      from: l.from,
      to: l.to,
      ...(l.label?.trim() ? { label: l.label.trim().slice(0, 60) } : {}),
    }));

  const frames: MindMapFrame[] = (input.frames ?? [])
    .map((f, idx) => ({
      id: "frame-" + (idx + 1),
      name: String(f.name ?? "")
        .trim()
        .slice(0, 60),
      ids: Array.from(new Set((f.ids ?? []).filter((id) => Boolean(nodes[id])))),
    }))
    .filter((f) => f.ids.length >= 2);

  return {
    version: 1,
    title,
    rootId: "root",
    layout: input.layout ?? "mind",
    edgeStyle: input.edgeStyle ?? "curve",
    rainbow: input.rainbow ?? true,
    nodes,
    links,
    frames,
    updatedAt: new Date().toISOString(),
  };
}

export function generateMindMapJson(input: MindMapGenerationInput): {
  doc: MindMapDocument;
  json: string;
  nodeCount: number;
} {
  const doc = buildMindMapDocument(input);
  const json = JSON.stringify(doc, null, 2) + "\n";
  return {
    doc,
    json,
    nodeCount: Object.keys(doc.nodes).length,
  };
}
