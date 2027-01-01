import {
  collectBranchIds,
  countDescendants,
  MINDMAP_MAX_NOTE_LENGTH,
  MINDMAP_MAX_TEXT_LENGTH,
  type MindMapDocument,
  type MindMapNode,
  parseMindMapJson,
  reviseMindMapText,
  sanitizeMindMapWebUrl,
} from "./MindmapCore.js";

export type MindMapProposedOp =
  | {
      op: "add_node";
      parentId: string;
      label: string;
      note?: string;
      id?: string;
      url?: string;
      filePath?: string;
    }
  | {
      op: "update_node";
      nodeId: string;
      label?: string;
      note?: string;
      url?: string;
      filePath?: string;
    }
  | {
      op: "delete_node";
      nodeId: string;
    }
  | {
      op: "add_link";
      from: string;
      to: string;
      label?: string;
    }
  | {
      op: "add_frame";
      name: string;
      ids: string[];
    };

export interface MindMapDiffItem {
  id: string;
  kind: "add_node" | "update_node" | "update_note" | "delete_node" | "add_link" | "add_frame";
  summary: string;
  nodeId?: string;
  parentId?: string;
  parentLabel?: string;
  label?: string;
  oldLabel?: string;
  note?: string;
  oldNote?: string;
  url?: string;
  filePath?: string;
  link?: { from: string; to: string; label?: string };
  frame?: { name: string; ids: string[] };
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export function diffMindMapDocuments(base: MindMapDocument, proposed: MindMapDocument): MindMapDiffItem[] {
  const items: MindMapDiffItem[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++seq}`;

  // 1. Added nodes (walk proposed in BFS order so parents come before children)
  const queue: string[] = [proposed.rootId];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const pNode = Object.hasOwn(proposed.nodes, id) ? proposed.nodes[id] : undefined;
    if (!pNode) continue;

    if (!Object.hasOwn(base.nodes, id) && id !== proposed.rootId) {
      const parentId =
        pNode.parentId &&
        (Object.hasOwn(base.nodes, pNode.parentId) || Object.hasOwn(proposed.nodes, pNode.parentId))
          ? pNode.parentId
          : base.rootId;
      const parentLabel =
        (Object.hasOwn(base.nodes, parentId) ? base.nodes[parentId]?.label : undefined) ??
        (Object.hasOwn(proposed.nodes, parentId) ? proposed.nodes[parentId]?.label : undefined) ??
        "根节点";
      items.push({
        id: nextId("add"),
        kind: "add_node",
        summary: `在「${parentLabel}」下新增节点「${pNode.label}」`,
        nodeId: id,
        parentId,
        parentLabel,
        label: pNode.label,
        note: pNode.note,
        url: sanitizeMindMapWebUrl(pNode.url),
        filePath: pNode.filePath,
      });
    } else if (Object.hasOwn(base.nodes, id)) {
      const bNode = base.nodes[id];
      const safeProposedUrl = sanitizeMindMapWebUrl(pNode.url);
      const labelChanged = bNode.label !== pNode.label;
      const urlChanged = (bNode.url ?? "") !== (safeProposedUrl ?? "");
      const filePathChanged = (bNode.filePath ?? "") !== (pNode.filePath ?? "");
      const moved =
        id !== base.rootId &&
        pNode.parentId !== null &&
        bNode.parentId !== pNode.parentId &&
        (Object.hasOwn(base.nodes, pNode.parentId) || Object.hasOwn(proposed.nodes, pNode.parentId));
      if (labelChanged || urlChanged || filePathChanged || moved) {
        const summary = labelChanged
          ? `修改节点「${bNode.label}」→「${pNode.label}」`
          : moved
            ? `移动节点「${pNode.label}」`
            : `更新节点「${pNode.label}」关联链接/文件`;
        items.push({
          id: nextId("upd"),
          kind: "update_node",
          summary,
          nodeId: id,
          ...(moved && pNode.parentId ? { parentId: pNode.parentId } : {}),
          label: pNode.label,
          oldLabel: bNode.label,
          ...(urlChanged ? { url: safeProposedUrl ?? "" } : {}),
          ...(filePathChanged ? { filePath: pNode.filePath ?? "" } : {}),
        });
      }
      if ((bNode.note ?? "") !== (pNode.note ?? "")) {
        items.push({
          id: nextId("note"),
          kind: "update_note",
          summary: `更新节点「${pNode.label}」批注`,
          nodeId: id,
          label: pNode.label,
          note: pNode.note ?? "",
          oldNote: bNode.note ?? "",
        });
      }
    }

    for (const cid of pNode.children ?? []) {
      queue.push(cid);
    }
  }

  // 2. Deleted nodes (skip descendants whose parent is already deleted)
  const deletedTopLevel = new Set<string>();
  const baseQueue: string[] = [base.rootId];
  const baseVisited = new Set<string>();
  while (baseQueue.length > 0) {
    const id = baseQueue.shift()!;
    if (baseVisited.has(id)) continue;
    baseVisited.add(id);
    const bNode = base.nodes[id];
    if (!bNode) continue;
    if (id !== base.rootId && !proposed.nodes[id]) {
      const parentDeleted = bNode.parentId ? deletedTopLevel.has(bNode.parentId) : false;
      deletedTopLevel.add(id);
      if (!parentDeleted) {
        const subCount = countDescendants(base, id);
        items.push({
          id: nextId("del"),
          kind: "delete_node",
          summary:
            subCount > 0
              ? `删除节点「${bNode.label}」（含 ${subCount} 个子节点）`
              : `删除节点「${bNode.label}」`,
          nodeId: id,
          oldLabel: bNode.label,
        });
      }
    }
    for (const cid of bNode.children ?? []) {
      baseQueue.push(cid);
    }
  }

  // 3. Added links
  const baseLinkKeys = new Set(base.links.map((l) => `${l.from}->${l.to}:${l.label ?? ""}`));
  for (const link of proposed.links) {
    const key = `${link.from}->${link.to}:${link.label ?? ""}`;
    if (!baseLinkKeys.has(key)) {
      const fromLabel = proposed.nodes[link.from]?.label ?? base.nodes[link.from]?.label ?? link.from;
      const toLabel = proposed.nodes[link.to]?.label ?? base.nodes[link.to]?.label ?? link.to;
      items.push({
        id: nextId("link"),
        kind: "add_link",
        summary: `新增跨节点连线：${fromLabel} → ${toLabel}${link.label ? `（${link.label}）` : ""}`,
        link: { from: link.from, to: link.to, label: link.label },
      });
    }
  }

  // 4. Added frames
  const baseFrameKeys = new Set(base.frames.map((f) => `${f.name}:${[...f.ids].sort().join(",")}`));
  for (const frame of proposed.frames) {
    const key = `${frame.name}:${[...frame.ids].sort().join(",")}`;
    if (!baseFrameKeys.has(key) && frame.ids.length >= 2) {
      items.push({
        id: nextId("frame"),
        kind: "add_frame",
        summary: `新增外框分组「${frame.name || "未命名分组"}」（${frame.ids.length} 个节点）`,
        frame: { name: frame.name, ids: frame.ids },
      });
    }
  }

  return items;
}

export function parseMindMapDraftItems(base: MindMapDocument, replacement: string): MindMapDiffItem[] {
  const cleaned = stripJsonCodeFence(replacement);
  if (!cleaned) return [];
  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return [];

    // Format A: structured operations { ops: MindMapProposedOp[] }
    if (Array.isArray(parsed.ops)) {
      const items: MindMapDiffItem[] = [];
      const pendingLabels = new Map<string, string>();
      let seq = 0;

      const resolveNodeLabel = (id: string): string =>
        (Object.hasOwn(base.nodes, id) ? base.nodes[id]?.label : undefined) ?? pendingLabels.get(id) ?? id;

      for (const rawOp of parsed.ops as Array<Record<string, unknown>>) {
        if (!rawOp || typeof rawOp !== "object") continue;
        const op = String(rawOp.op ?? "");
        if (op === "add_node") {
          const parentId =
            typeof rawOp.parentId === "string" && rawOp.parentId ? rawOp.parentId : base.rootId;
          const label = String(rawOp.label ?? rawOp.text ?? "")
            .trim()
            .slice(0, MINDMAP_MAX_TEXT_LENGTH);
          if (!label) continue;
          const nodeId =
            typeof rawOp.id === "string" && rawOp.id.trim()
              ? rawOp.id.trim()
              : `ai-${Date.now().toString(36)}-${++seq}`;
          pendingLabels.set(nodeId, label);
          const parentLabel = resolveNodeLabel(parentId);
          items.push({
            id: `op-add-${++seq}`,
            kind: "add_node",
            summary: `在「${parentLabel}」下新增节点「${label}」`,
            nodeId,
            parentId,
            parentLabel,
            label,
            note: typeof rawOp.note === "string" && rawOp.note.trim() ? rawOp.note.trim() : undefined,
            url: sanitizeMindMapWebUrl(rawOp.url),
            filePath:
              typeof rawOp.filePath === "string" && rawOp.filePath.trim() ? rawOp.filePath.trim() : undefined,
          });
        } else if (op === "update_node") {
          const nodeId = typeof rawOp.nodeId === "string" ? rawOp.nodeId : "";
          const existing = Object.hasOwn(base.nodes, nodeId) ? base.nodes[nodeId] : undefined;
          if (!existing) continue;
          const nextLabel =
            typeof rawOp.label === "string" && rawOp.label.trim()
              ? rawOp.label.trim().slice(0, MINDMAP_MAX_TEXT_LENGTH)
              : undefined;
          const hasNote = typeof rawOp.note === "string";
          const nextNote = hasNote ? String(rawOp.note).slice(0, MINDMAP_MAX_NOTE_LENGTH) : undefined;
          const rawUrl = typeof rawOp.url === "string" ? rawOp.url.trim() : undefined;
          const nextUrl =
            rawUrl === undefined ? undefined : rawUrl === "" ? "" : sanitizeMindMapWebUrl(rawUrl);
          const nextFilePath = typeof rawOp.filePath === "string" ? rawOp.filePath.trim() : undefined;
          const labelChanged = Boolean(nextLabel && nextLabel !== existing.label);
          const urlChanged = nextUrl !== undefined && nextUrl !== (existing.url ?? "");
          const filePathChanged = nextFilePath !== undefined && nextFilePath !== (existing.filePath ?? "");
          if (labelChanged || urlChanged || filePathChanged) {
            const targetLabel = nextLabel ?? existing.label;
            items.push({
              id: `op-upd-${++seq}`,
              kind: "update_node",
              summary: labelChanged
                ? `修改节点「${existing.label}」→「${targetLabel}」`
                : `更新节点「${existing.label}」关联链接/文件`,
              nodeId,
              label: targetLabel,
              oldLabel: existing.label,
              url: nextUrl,
              filePath: nextFilePath,
            });
          }
          if (hasNote && (nextNote ?? "") !== (existing.note ?? "")) {
            items.push({
              id: `op-note-${++seq}`,
              kind: "update_note",
              summary: `更新节点「${nextLabel ?? existing.label}」批注`,
              nodeId,
              label: nextLabel ?? existing.label,
              note: nextNote ?? "",
              oldNote: existing.note ?? "",
            });
          }
        } else if (op === "delete_node") {
          const nodeId = typeof rawOp.nodeId === "string" ? rawOp.nodeId : "";
          const existing = Object.hasOwn(base.nodes, nodeId) ? base.nodes[nodeId] : undefined;
          if (!existing || nodeId === base.rootId) continue;
          const subCount = countDescendants(base, nodeId);
          items.push({
            id: `op-del-${++seq}`,
            kind: "delete_node",
            summary:
              subCount > 0
                ? `删除节点「${existing.label}」（含 ${subCount} 个子节点）`
                : `删除节点「${existing.label}」`,
            nodeId,
            oldLabel: existing.label,
          });
        } else if (op === "add_link") {
          const from = typeof rawOp.from === "string" ? rawOp.from : "";
          const to = typeof rawOp.to === "string" ? rawOp.to : "";
          if (!from || !to || from === to) continue;
          const label =
            typeof rawOp.label === "string" && rawOp.label.trim()
              ? rawOp.label.trim().slice(0, 60)
              : undefined;
          items.push({
            id: `op-link-${++seq}`,
            kind: "add_link",
            summary: `新增跨节点连线：${resolveNodeLabel(from)} → ${resolveNodeLabel(to)}${label ? `（${label}）` : ""}`,
            link: { from, to, label },
          });
        } else if (op === "add_frame") {
          const name = typeof rawOp.name === "string" ? rawOp.name.trim().slice(0, 60) : "";
          const ids = Array.isArray(rawOp.ids) ? rawOp.ids.map(String).filter(Boolean) : [];
          if (ids.length < 2) continue;
          items.push({
            id: `op-frame-${++seq}`,
            kind: "add_frame",
            summary: `新增外框分组「${name || "未命名分组"}」（${ids.length} 个节点）`,
            frame: { name, ids },
          });
        }
      }
      return items;
    }

    // Format B: full replacement MindMapDocument JSON
    if (parsed.nodes && (typeof parsed.nodes === "object" || Array.isArray(parsed.nodes))) {
      const proposed = parseMindMapJson(cleaned, base.title);
      return diffMindMapDocuments(base, proposed);
    }
  } catch {
    return [];
  }
  return [];
}

export function applySelectedMindMapDiffs(
  base: MindMapDocument,
  items: MindMapDiffItem[],
  selectedIds: Set<string>
): MindMapDocument {
  const nodes: Record<string, MindMapNode> = Object.create(null);
  for (const [id, node] of Object.entries(base.nodes)) {
    nodes[id] = {
      ...node,
      children: [...node.children],
      refs: node.refs ? node.refs.map((r) => ({ ...r })) : undefined,
      marks: node.marks ? [...node.marks] : undefined,
    };
  }
  let links = base.links.map((l) => ({ ...l }));
  let frames = base.frames.map((f) => ({ ...f, ids: [...f.ids] }));
  const renamedIds = new Map<string, string>();
  const resolveId = (id: string): string => renamedIds.get(id) ?? id;
  const hasNode = (id: string): boolean => Object.hasOwn(nodes, id);
  const wouldCreateCycle = (nodeId: string, candidateParentId: string): boolean => {
    let cur: string | null = candidateParentId;
    const seen = new Set<string>();
    while (cur) {
      if (cur === nodeId || seen.has(cur)) return true;
      seen.add(cur);
      cur = hasNode(cur) ? nodes[cur].parentId : null;
    }
    return false;
  };

  let seq = 0;
  for (const item of items) {
    if (!selectedIds.has(item.id)) continue;

    if (item.kind === "add_node" && item.label) {
      const requestedParent = item.parentId ? resolveId(item.parentId) : base.rootId;
      const parentId = hasNode(requestedParent) ? requestedParent : base.rootId;
      const originalNodeId = item.nodeId || `ai-node-${Date.now().toString(36)}-${++seq}`;
      let nodeId = originalNodeId;
      while (hasNode(nodeId)) {
        nodeId = `${originalNodeId}-${++seq}`;
      }
      if (item.nodeId && nodeId !== item.nodeId) {
        renamedIds.set(item.nodeId, nodeId);
      }
      nodes[nodeId] = {
        id: nodeId,
        label: item.label.slice(0, MINDMAP_MAX_TEXT_LENGTH),
        parentId,
        children: [],
        note: item.note?.slice(0, MINDMAP_MAX_NOTE_LENGTH),
        url: sanitizeMindMapWebUrl(item.url),
        filePath: item.filePath,
      };
      if (hasNode(parentId) && !nodes[parentId].children.includes(nodeId)) {
        nodes[parentId].children.push(nodeId);
        nodes[parentId].collapsed = false;
      }
    } else if (item.kind === "update_node" && item.nodeId && hasNode(resolveId(item.nodeId))) {
      const resolvedNodeId = resolveId(item.nodeId);
      const target = nodes[resolvedNodeId];
      const nextUrl =
        item.url === undefined
          ? target.url
          : item.url === ""
            ? undefined
            : (sanitizeMindMapWebUrl(item.url) ?? target.url);
      let nextParentId = target.parentId;
      if (item.parentId && resolvedNodeId !== base.rootId && hasNode(resolveId(item.parentId))) {
        const candidateParent = resolveId(item.parentId);
        if (candidateParent !== target.parentId && !wouldCreateCycle(resolvedNodeId, candidateParent)) {
          if (target.parentId && hasNode(target.parentId)) {
            nodes[target.parentId].children = nodes[target.parentId].children.filter(
              (cid) => cid !== resolvedNodeId
            );
          }
          if (!nodes[candidateParent].children.includes(resolvedNodeId)) {
            nodes[candidateParent].children.push(resolvedNodeId);
            nodes[candidateParent].collapsed = false;
          }
          nextParentId = candidateParent;
        }
      }
      nodes[resolvedNodeId] = {
        ...(item.label ? reviseMindMapText(target, item.label.slice(0, MINDMAP_MAX_TEXT_LENGTH)) : target),
        parentId: nextParentId,
        url: nextUrl,
        filePath: item.filePath !== undefined ? item.filePath || undefined : target.filePath,
      };
    } else if (item.kind === "update_note" && item.nodeId && hasNode(resolveId(item.nodeId))) {
      const resolvedNodeId = resolveId(item.nodeId);
      nodes[resolvedNodeId] = {
        ...nodes[resolvedNodeId],
        note: item.note?.trim() ? item.note.slice(0, MINDMAP_MAX_NOTE_LENGTH) : undefined,
      };
    } else if (
      item.kind === "delete_node" &&
      item.nodeId &&
      resolveId(item.nodeId) !== base.rootId &&
      hasNode(resolveId(item.nodeId))
    ) {
      const resolvedNodeId = resolveId(item.nodeId);
      const tempDoc: MindMapDocument = { ...base, nodes, links, frames };
      const toRemove = collectBranchIds(tempDoc, [resolvedNodeId]);
      const parentId = nodes[resolvedNodeId]?.parentId;
      if (parentId && hasNode(parentId)) {
        nodes[parentId].children = nodes[parentId].children.filter((cid) => !toRemove.has(cid));
      }
      for (const rid of toRemove) {
        delete nodes[rid];
      }
      links = links.filter((l) => !toRemove.has(l.from) && !toRemove.has(l.to));
      frames = frames
        .map((f) => ({ ...f, ids: f.ids.filter((id) => !toRemove.has(id)) }))
        .filter((f) => f.ids.length >= 2);
    } else if (item.kind === "add_link" && item.link) {
      const from = resolveId(item.link.from);
      const to = resolveId(item.link.to);
      const { label } = item.link;
      if (from !== to && hasNode(from) && hasNode(to)) {
        const dup = links.some((l) => l.from === from && l.to === to && (l.label ?? "") === (label ?? ""));
        if (!dup) {
          links.push({ id: `link-${Date.now().toString(36)}-${++seq}`, from, to, label });
        }
      }
    } else if (item.kind === "add_frame" && item.frame) {
      const validIds = Array.from(
        new Set(item.frame.ids.map((id) => resolveId(id)).filter((id) => hasNode(id)))
      );
      if (validIds.length >= 2) {
        frames.push({
          id: `frame-${Date.now().toString(36)}-${++seq}`,
          name: item.frame.name.slice(0, 60),
          ids: validIds,
        });
      }
    }
  }

  return {
    ...base,
    title: hasNode(base.rootId) ? nodes[base.rootId]?.label || base.title : base.title,
    nodes,
    links,
    frames,
    updatedAt: new Date().toISOString(),
  };
}
