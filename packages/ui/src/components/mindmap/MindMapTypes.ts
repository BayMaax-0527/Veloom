import type { CanvasDraftRecord, SearchLocation } from "@veloom/shared";
import { type I18nKey, t } from "@veloom/shared/I18n.js";
import {
  collectBranchIds,
  type MindMapDocument,
  type MindMapLayout,
  type MindMapNode,
  type MindMapRef,
  serializeMindMapToPlaybook,
} from "@veloom/shared/Mindmap.js";
import { basenameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { AlignHorizontalSpaceAround, GitFork, ListTree, Network, Rows3 } from "lucide-react";
import type React from "react";
import { createContext } from "react";
import type { AutoSaveScope } from "../AutoSaveRegistry.js";
import type { DocumentAiStatus } from "../DocumentAiStatusCapsule.js";
import type { MindMapBox } from "./Layout.js";

export const MINDMAP_TOOL_PRIORITY = [
  "layout",
  "wire",
  "child",
  "sibling",
  "undo",
  "redo",
  "color",
  "highlight",
  "cross",
  "frame",
  "url",
  "filePath",
  "image",
] as const;

export interface MindMapCanvasProps {
  filePath: string;
  relativePath: string;
  fileName: string;
  projectRoot?: string | null;
  rawContent: string;
  compact?: boolean;
  initialMode?: "read" | "edit";
  autoSaveScope?: AutoSaveScope;
  searchLocation?: Extract<SearchLocation, { kind: "mindmap" }>;
  fileActions?: React.ReactNode;
  onBack?: () => void;
  backLabel?: string;
  onSave: (nextJson: string) => Promise<void>;
  onReload: () => Promise<unknown>;
  onDirtyChange?: (dirty: boolean) => void;
  onAnchorChange: (
    anchor: { nodeId?: string; nodeIds?: string[]; nodePath: string[]; summary: string } | null
  ) => void;
  onAskAiForBranch: (promptText: string) => void;
  onSendSelectionToAi?: (promptText: string, nodeIds?: string[]) => void;
  onAskHere?: () => void;
  onCreateFromMap?: (nodeIds?: string[]) => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  aiDrafts?: CanvasDraftRecord[];
  inlineAiStatus?: DocumentAiStatus | null;
  onOpenInlineAiReply?: () => void;
  onResolveAiDraft?: (draftId: string, accept: boolean, mergedJson?: string) => Promise<void>;
}

export type RelationSelection = {
  kind: "branch" | "link" | "frame";
  id: string;
  point: { x: number; y: number } | null;
};

export type InteractionMode =
  { kind: "link"; from: string; pointer?: { x: number; y: number } } | { kind: "frame" } | null;

export type ModalDialog =
  | { kind: "url"; nodeId: string }
  | { kind: "filePath"; nodeId: string }
  | { kind: "fileView"; nodeId: string; nodeName: string; refs: MindMapRef[] }
  | { kind: "keys" }
  | { kind: "analysis" }
  | { kind: "aiRewrite"; nodeIds: string[]; excerpt: string }
  | null;

export type FollowSubmenuKind = "color" | "highlight" | "more" | null;

export interface CanvasApi {
  remoteImages: Map<string, { raw: string; result: Promise<string>; dataUrl?: string }>;
  editing: boolean;
  doc: MindMapDocument;
  selected: string[];
  typing: { id: string; text: string } | null;
  noteId: string | null;
  relation: RelationSelection | null;
  mode: InteractionMode;
  recordRange: (start: number | null, end: number | null) => void;
  setTypingText: (id: string, text: string) => void;
  finishTyping: () => void;
  cancelTyping: () => void;
  startRename: (id: string) => void;
  toggleFold: (id: string) => void;
  openNote: (id: string) => void;
  closeNote: () => void;
  changeNote: (id: string, text: string) => void;
  changeCaption: (text: string) => void;
  finishCaption: (cancel: boolean) => void;
  resolveImageSrc: (raw: string) => string;
  openUrl: (url: string) => void;
  openFileRef: (node: MindMapNode) => void;
  saveNow: () => void;
}

export const CanvasApiContext = createContext<CanvasApi | null>(null);

export const LAYOUT_ICONS: Record<MindMapLayout, React.ComponentType<{ size?: number }>> = {
  mind: GitFork,
  logic: ListTree,
  catalog: Rows3,
  org: Network,
  timeline: AlignHorizontalSpaceAround,
};

export const MINDMAP_LAYOUT_LABEL_KEYS: Record<MindMapLayout, I18nKey> = {
  mind: "ms.mm.layout.mind",
  logic: "ms.mm.layout.logic",
  catalog: "ms.mm.layout.catalog",
  org: "ms.mm.layout.org",
  timeline: "ms.mm.layout.timeline",
};

export interface TopicNodeData extends Record<string, unknown> {
  box: MindMapBox;
}

export interface WireEdgeData extends Record<string, unknown> {
  path: string;
  color: string;
  depth: number;
  cross: boolean;
  relationKind: "branch" | "link";
  relationId: string;
  label?: string;
}

export function makeId(prefix = "n"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function getNodeFileRefs(node: MindMapNode): MindMapRef[] {
  const out: MindMapRef[] = [];
  const seen = new Set<string>();
  const pushRef = (ref: MindMapRef) => {
    const key = `${ref.kind}:${ref.target}`;
    if (!ref.target || seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };
  if (node.filePath?.trim()) {
    const target = node.filePath.trim();
    pushRef({ kind: "file", label: basenameWorkspacePath(target) || target, target });
  }
  for (const ref of node.refs ?? []) {
    if (ref.kind === "file" || ref.kind === "loom_note") {
      pushRef(ref);
    }
  }
  return out;
}

export function withNodeFileRefs(node: MindMapNode, nextFileRefs: MindMapRef[]): MindMapNode {
  const deduped: MindMapRef[] = [];
  const seen = new Set<string>();
  for (const ref of nextFileRefs) {
    const target = ref.target.trim();
    if (!target) continue;
    const key = `${ref.kind}:${target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      kind: ref.kind,
      label: ref.label.trim() || target.split("/").pop() || target,
      target,
    });
  }
  const urlRefs = (node.refs ?? []).filter((r) => r.kind === "url");
  const combined = [...deduped, ...urlRefs];
  const primaryFile = deduped.find((r) => r.kind === "file")?.target;
  return {
    ...node,
    filePath: primaryFile,
    refs: combined.length > 0 ? combined : undefined,
  };
}

export function buildMindMapAiPrompt(params: {
  doc: MindMapDocument;
  relativePath: string;
  scopeLabel: string;
  scopeIds?: string[];
  instruction: string;
}): string {
  const { doc, relativePath, scopeLabel, scopeIds, instruction } = params;
  const outlineText = serializeMindMapToPlaybook(doc, scopeIds);
  const included = scopeIds && collectBranchIds(doc, scopeIds);
  const idIndex = Object.values(doc.nodes)
    .filter((n) => !included || included.has(n.id))
    .slice(0, 80)
    .map((n) => `${n.id}: ${n.label}`)
    .join(" | ");

  const selectedPart =
    scopeIds && scopeIds.length > 0 ? t("ms.mm.aiPromptSelectedNodes", { ids: scopeIds.join(", ") }) : "";
  return t("ms.mm.aiPromptTemplate", {
    path: relativePath,
    scope: scopeLabel,
    rootId: doc.rootId,
    selectedPart,
    outline: outlineText.slice(0, 3000),
    idIndex: idIndex.slice(0, 1200),
    instruction,
  });
}
