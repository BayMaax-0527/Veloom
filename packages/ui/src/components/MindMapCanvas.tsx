import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Background,
  BaseEdge,
  Handle,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  ViewportPortal,
  useReactFlow,
  useViewport,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  AlignHorizontalSpaceAround,
  Check,
  ChevronDown,
  CornerDownRight,
  Download,
  Ellipsis,
  FileText,
  GitFork,
  Group,
  Highlighter,
  ImageOff,
  ImagePlus,
  Keyboard,
  Link2,
  ListTree,
  Map as MapIcon,
  MessageSquareText,
  Minus,
  Network,
  Palette,
  Paperclip,
  Pencil,
  Plus,
  Rainbow,
  Redo2,
  Rows3,
  Save,
  Scan,
  Slash,
  Sparkles,
  Spline,
  Trash2,
  Undo2,
  Unlink,
  Wand2,
  Waypoints,
  X,
} from "lucide-react";
import { formatAttachmentKindLabel } from "../../../shared/src/attachment-types.js";
import { buildLocalMediaUrl } from "../../../shared/src/media-portals.js";
import {
  MINDMAP_LAYOUTS,
  MINDMAP_MAX_NOTE_LENGTH,
  MINDMAP_MAX_TEXT_LENGTH,
  applySelectedMindMapDiffs,
  collectBranchIds,
  getNodePathLabels,
  parseMindMapDraftItems,
  parseMindMapJson,
  reviseMindMapText,
  serializeMindMapToPlaybook,
  type MindMapDiffItem,
  type MindMapDocument,
  type MindMapEdgeStyle,
  type MindMapLayout,
  type MindMapNode,
  type MindMapRef,
} from "../../../shared/src/mindmap.js";
import type { CanvasDraftRecord } from "../../../shared/src/types.js";
import {
  exportMindMapToFile,
  resolveMindMapImageAbsPath,
  type MindMapExportFormat,
} from "./mindmap/export.js";
import {
  AttachmentKindIcon,
  WorkspaceAttachmentPicker,
  type PickedAttachmentItem,
} from "./WorkspaceAttachmentPicker.js";
import {
  MINDMAP_HIGHLIGHTS,
  MINDMAP_INK_COLORS,
  branchColor,
  branchPath,
  crossPath,
  frameBounds,
  layoutMindMap,
  pathMidpoint,
  type MindMapBox,
  type MindMapGeometry,
} from "./mindmap/layout.js";

import { ArrowLeft } from "lucide-react";
import { EditorToolStrip, ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { DocumentAiStatusCapsule, type DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { InlineAiRewritePopover } from "./InlineAiRewritePopover.js";
import { useEditorDraft } from "./editorDrafts.js";

const MINDMAP_TOOL_PRIORITY = [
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

interface Props {
  filePath: string;
  relativePath: string;
  fileName: string;
  projectRoot?: string | null;
  rawContent: string;
  compact?: boolean;
  initialMode?: "read" | "edit";
  fileActions?: React.ReactNode;
  onBack?: () => void;
  backLabel?: string;
  onSave: (nextJson: string) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onAnchorChange: (anchor: { nodeId: string; nodePath: string[]; summary: string } | null) => void;
  onAskAiForBranch: (promptText: string) => void;
  onAskHere?: () => void;
  onCreateFromMap?: (nodeIds?: string[]) => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  aiDrafts?: CanvasDraftRecord[];
  inlineAiStatus?: DocumentAiStatus | null;
  onOpenInlineAiReply?: () => void;
  onResolveAiDraft?: (draftId: string, accept: boolean, mergedJson?: string) => Promise<void>;
}

function getNodeFileRefs(node: MindMapNode): MindMapRef[] {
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
    pushRef({ kind: "file", label: target.split("/").pop() || target, target });
  }
  for (const ref of node.refs ?? []) {
    if (ref.kind === "file" || ref.kind === "loom_note") {
      pushRef(ref);
    }
  }
  return out;
}

function withNodeFileRefs(node: MindMapNode, nextFileRefs: MindMapRef[]): MindMapNode {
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

type RelationSelection = {
  kind: "branch" | "link" | "frame";
  id: string;
  point: { x: number; y: number } | null;
};

type InteractionMode =
  | { kind: "link"; from: string; pointer?: { x: number; y: number } }
  | { kind: "frame" }
  | null;

type ModalDialog =
  | { kind: "url"; nodeId: string }
  | { kind: "filePath"; nodeId: string }
  | { kind: "fileView"; nodeId: string; nodeName: string; refs: MindMapRef[] }
  | { kind: "keys" }
  | { kind: "analysis" }
  | { kind: "aiRewrite"; nodeIds: string[]; excerpt: string }
  | null;

interface CanvasApi {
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

const CanvasApiContext = createContext<CanvasApi | null>(null);

const LAYOUT_ICONS: Record<MindMapLayout, React.ComponentType<{ size?: number }>> = {
  mind: GitFork,
  logic: ListTree,
  catalog: Rows3,
  org: Network,
  timeline: AlignHorizontalSpaceAround,
};

function makeId(prefix = "n"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function MarkedLabel({ node }: { node: MindMapNode }) {
  const spans: Array<{ text: string; color?: string; highlight?: string }> = [];
  for (let i = 0; i < node.label.length; i += 1) {
    const mark = node.marks?.[i] ?? null;
    const color = mark?.color;
    const highlight = mark?.highlight;
    const last = spans[spans.length - 1];
    if (last && last.color === color && last.highlight === highlight) {
      last.text += node.label[i];
    } else {
      spans.push({ text: node.label[i], color, highlight });
    }
  }
  return (
    <>
      {spans.map((part, idx) => (
        <span
          key={idx}
          style={{
            color: part.color || (part.highlight ? "#22262b" : undefined),
            backgroundColor: part.highlight,
            borderRadius: part.highlight ? 2 : undefined,
            padding: part.highlight ? "0 1px" : undefined,
          }}
        >
          {part.text}
        </span>
      ))}
    </>
  );
}

interface TopicNodeData extends Record<string, unknown> {
  box: MindMapBox;
}

function TopicNode({ data }: NodeProps<Node<TopicNodeData>>) {
  const api = useContext(CanvasApiContext);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { box } = data;
  const n = box.node;
  const isSelected = Boolean(api?.selected.includes(n.id));
  const isEditing = api?.typing?.id === n.id;
  const isNoteOpen = api?.noteId === n.id;

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  if (!api) return null;

  const foldDir = box.direction === "catalog" ? "down" : box.direction;
  const bColor = branchColor(api.doc, box.branch);

  return (
    <div
      className={`mm-topic depth-${Math.min(2, box.depth)} ${isSelected ? "selected" : ""}`}
      style={
        {
          width: box.w,
          height: box.h,
          "--mm-branch-ink": bColor,
        } as React.CSSProperties
      }
      title={n.label}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (api.editing && !api.mode) api.startRename(n.id);
      }}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="mm-port" />
      <Handle type="source" position={Position.Right} isConnectable={false} className="mm-port" />

      {n.image && (
        <img
          className="mm-topic-image"
          src={api.resolveImageSrc(n.image)}
          alt={n.imageName || "节点图片"}
          draggable={false}
        />
      )}

      <div className="mm-topic-row">
        {isEditing ? (
          <input
            ref={inputRef}
            className="mm-topic-input nodrag nopan"
            maxLength={MINDMAP_MAX_TEXT_LENGTH}
            value={api.typing?.text ?? n.label}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onSelect={(e) => api.recordRange(e.currentTarget.selectionStart, e.currentTarget.selectionEnd)}
            onKeyUp={(e) => api.recordRange(e.currentTarget.selectionStart, e.currentTarget.selectionEnd)}
            onChange={(e) => api.setTypingText(n.id, e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                api.finishTyping();
              } else if (e.key === "Escape") {
                e.stopPropagation();
                api.cancelTyping();
              }
            }}
          />
        ) : (
          <span className="mm-topic-label">
            <MarkedLabel node={n} />
          </span>
        )}

        {!isEditing && (() => {
          const fileRefs = getNodeFileRefs(n);
          if (fileRefs.length === 0) return null;
          const tip =
            fileRefs.length === 1
              ? `打开参考资料：${fileRefs[0].target}`
              : `已挂载 ${fileRefs.length} 份参考资料：${fileRefs.map((r) => r.label).join("、")}`;
          return (
            <button
              type="button"
              className={`mm-topic-badge nodrag nopan${fileRefs.length > 1 ? " has-count" : ""}`}
              title={tip}
              onClick={(e) => {
                e.stopPropagation();
                api.openFileRef(n);
              }}
            >
              <FileText size={12} />
              {fileRefs.length > 1 && <span>{fileRefs.length}</span>}
            </button>
          );
        })()}

        {!isEditing && n.url && (
          <button
            type="button"
            className="mm-topic-badge nodrag nopan"
            title={`打开链接：${n.url}`}
            onClick={(e) => {
              e.stopPropagation();
              api.openUrl(n.url!);
            }}
          >
            <Link2 size={12} />
          </button>
        )}
      </div>

      {/* Fold / Unfold count badge */}
      {box.count > 0 && (
        <button
          type="button"
          className={`mm-fold-btn dir-${foldDir} ${n.collapsed ? "folded" : ""} nodrag nopan`}
          title={n.collapsed ? `展开 ${box.count} 个子节点` : "折叠子节点"}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            api.toggleFold(n.id);
          }}
        >
          {n.collapsed ? <span>{box.count}</span> : <Minus size={9} strokeWidth={2.2} />}
        </button>
      )}

      {/* Corner Node Note Popover Trigger */}
      {!api.mode && (api.editing || n.note) && (
        <button
          type="button"
          className={`mm-note-trigger ${n.note ? "has-note" : ""} nodrag nopan`}
          title={api.editing ? (n.note ? "编辑批注" : "添加批注") : "查看批注"}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            if (isNoteOpen) api.closeNote();
            else api.openNote(n.id);
          }}
        >
          <MessageSquareText size={11} />
        </button>
      )}

      {isNoteOpen && (
        <div
          className="mm-note-popover nodrag nopan"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <div className="mm-note-pop-head">
            <span>节点批注</span>
            <button type="button" className="icon-btn-sm" onClick={api.closeNote}>
              <X size={12} />
            </button>
          </div>
          <textarea
            className="mm-note-textarea"
            rows={4}
            maxLength={MINDMAP_MAX_NOTE_LENGTH}
            placeholder="记录该节点的说明、依据或待办事项…"
            value={n.note ?? ""}
            readOnly={!api.editing}
            autoFocus={api.editing}
            onChange={(e) => api.changeNote(n.id, e.target.value)}
            onKeyDown={(e) => {
              if (api.editing && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                api.saveNow();
              }
              if (e.key === "Escape") {
                e.stopPropagation();
                api.closeNote();
              }
            }}
          />
          <div className="mm-note-pop-foot">
            <span>{(n.note ?? "").length} / {MINDMAP_MAX_NOTE_LENGTH}</span>
            <button type="button" className="btn-primary mm-tool-btn" onClick={api.closeNote}>
              完成
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface WireEdgeData extends Record<string, unknown> {
  path: string;
  color: string;
  depth: number;
  cross: boolean;
  relationKind: "branch" | "link";
  relationId: string;
  label?: string;
}

function WireEdge({ id, data }: EdgeProps<Edge<WireEdgeData>>) {
  const api = useContext(CanvasApiContext);
  if (!data) return null;
  const selected = api?.relation?.id === data.relationId;
  const midpoint = useMemo(() => (data.label ? pathMidpoint(data.path) : null), [data.path, data.label]);

  return (
    <BaseEdge
      id={id}
      path={data.path}
      interactionWidth={16}
      label={data.label}
      labelX={midpoint?.x}
      labelY={midpoint?.y}
      labelStyle={{ fontSize: 11.5, fill: "var(--vl-ink)" }}
      labelBgStyle={{ fill: "var(--vl-bg)", fillOpacity: 0.92 }}
      labelBgPadding={[4, 2]}
      style={{
        stroke: selected ? "var(--vl-ink)" : data.color,
        strokeWidth: selected ? 2.8 : data.cross ? 1.7 : data.depth === 1 ? 2.2 : 1.5,
        strokeDasharray: data.cross ? "5 5" : undefined,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        fill: "none",
      }}
    />
  );
}

const NODE_TYPES = { topic: TopicNode };
const EDGE_TYPES = { wire: WireEdge };

function LinkPreviewOverlay({
  from,
  style,
  initialPointer,
  canvasRef,
}: {
  from: MindMapBox | undefined;
  style: MindMapEdgeStyle;
  initialPointer?: { x: number; y: number };
  canvasRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { x, y, zoom } = useViewport();
  const [cursor, setCursor] = useState(initialPointer ?? null);

  useEffect(() => {
    const pane = canvasRef.current;
    if (!pane) return;
    const onMove = (e: PointerEvent) => setCursor({ x: e.clientX, y: e.clientY });
    const onLeave = () => setCursor(null);
    pane.addEventListener("pointermove", onMove);
    pane.addEventListener("pointerleave", onLeave);
    return () => {
      pane.removeEventListener("pointermove", onMove);
      pane.removeEventListener("pointerleave", onLeave);
    };
  }, [canvasRef]);

  const pane = canvasRef.current;
  if (!from || !pane || !cursor) return null;
  const rect = pane.getBoundingClientRect();
  if (cursor.x < rect.left || cursor.x > rect.right || cursor.y < rect.top || cursor.y > rect.bottom) {
    return null;
  }
  const tip = {
    x: (cursor.x - rect.left - x) / zoom,
    y: (cursor.y - rect.top - y) / zoom,
    w: 0,
    h: 0,
  };
  return (
    <ViewportPortal>
      <svg className="mm-decor-svg mm-link-preview" aria-hidden="true">
        <path d={crossPath(from, tip, style)} />
      </svg>
    </ViewportPortal>
  );
}

function FramesAndTimelineOverlay({
  doc,
  geometry,
  selectedFrameId,
  onSelectFrame,
}: {
  doc: MindMapDocument;
  geometry: MindMapGeometry;
  selectedFrameId: string | null;
  onSelectFrame: (e: React.MouseEvent, frameId: string, editCaption: boolean) => void;
}) {
  const { boxes, decorations, root } = geometry;
  return (
    <ViewportPortal>
      <svg className="mm-decor-svg" aria-hidden="true">
        {doc.frames.map((frame) => {
          const g = frameBounds(frame.ids, boxes);
          if (!g || frame.ids.filter((id) => boxes.has(id)).length < 2) return null;
          const isSel = selectedFrameId === frame.id;
          return (
            <g
              key={frame.id}
              className={`mm-frame-group ${isSel ? "selected" : ""}`}
              onClick={(e) => onSelectFrame(e, frame.id, false)}
              onDoubleClick={(e) => onSelectFrame(e, frame.id, true)}
            >
              <rect
                x={g.x - 16}
                y={g.y - 14}
                width={g.w + 32}
                height={g.h + 28}
                rx={12}
                className="mm-frame-outline"
              />
              <rect
                x={g.x - 16}
                y={g.y - 14}
                width={g.w + 32}
                height={g.h + 28}
                rx={12}
                className="mm-frame-hit"
              />
              {frame.name && (
                <g className="mm-frame-label">
                  <rect
                    x={g.x - 2}
                    y={g.y - 24}
                    width={Math.max(48, frame.name.length * 12 + 14)}
                    height={19}
                    rx={5}
                  />
                  <text x={g.x + 4} y={g.y - 11}>
                    {frame.name}
                  </text>
                </g>
              )}
            </g>
          );
        })}

        {decorations.length > 0 && (
          <g className="mm-timeline-spine">
            <path
              d={`M${root.x + root.w / 2},0 H${decorations[decorations.length - 1].x + 24}`}
            />
            {decorations.map((dec) => (
              <circle
                key={dec.id}
                cx={dec.x}
                cy={0}
                r={4}
                fill="var(--vl-bg)"
                stroke={branchColor(doc, dec.branch)}
                strokeWidth={2}
              />
            ))}
          </g>
        )}
      </svg>
    </ViewportPortal>
  );
}

function CaptionFloatingInput({ api }: { api: CanvasApi }) {
  const { relation, doc } = api;
  const { x, y, zoom } = useViewport();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelledRef = useRef(false);

  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [relation?.id]);

  if (!relation?.point) return null;

  const initialValue =
    relation.kind === "frame"
      ? doc.frames.find((f) => f.id === relation.id)?.name ?? ""
      : relation.kind === "link"
        ? doc.links.find((l) => l.id === relation.id)?.label ?? ""
        : doc.nodes[relation.id]?.branchLabel ?? "";

  return (
    <input
      ref={inputRef}
      className="mm-caption-input nodrag nopan"
      maxLength={60}
      placeholder={relation.kind === "frame" ? "输入外框标题…" : "输入连线标注…"}
      defaultValue={initialValue}
      style={{
        left: relation.point.x * zoom + x,
        top: relation.point.y * zoom + y,
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onChange={(e) => api.changeCaption(e.currentTarget.value)}
      onBlur={() => api.finishCaption(cancelledRef.current)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" || e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancelledRef.current = e.key === "Escape";
          e.currentTarget.blur();
        }
      }}
    />
  );
}

function FollowToolbarOverlay({
  geometry,
  ids,
  canvasRef,
  children,
}: {
  geometry: MindMapGeometry;
  ids: string[];
  canvasRef: React.RefObject<HTMLDivElement | null>;
  children: React.ReactNode;
}) {
  const { x, y, zoom } = useViewport();
  const [canvasDim, setCanvasDim] = useState({ width: 0, height: 0 });
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 280, h: 36 });

  useLayoutEffect(() => {
    const pane = canvasRef.current;
    if (!pane) return;
    const update = () => setCanvasDim({ width: pane.clientWidth, height: pane.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(pane);
    return () => ro.disconnect();
  }, [canvasRef]);

  const { width, height } = canvasDim;

  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([entry]) => {
      const el = entry.target as HTMLElement;
      setSize({ w: el.offsetWidth || 280, h: el.offsetHeight || 36 });
    });
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);

  const bounds = frameBounds(ids, geometry.boxes);
  if (!bounds || width <= 0 || height <= 0) return null;

  const left = bounds.x * zoom + x;
  const right = (bounds.x + bounds.w) * zoom + x;
  const top = bounds.y * zoom + y;
  const bottom = (bounds.y + bounds.h) * zoom + y;
  const outside = right < 0 || left > width || bottom < 0 || top > height;

  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const candidates = [top - size.h - 10, bottom + 10].map((cy) => ({
    x: clamp((left + right - size.w) / 2, 8, Math.max(8, width - size.w - 8)),
    y: clamp(cy, 8, Math.max(8, height - size.h - 8)),
  }));
  const chosen = candidates[0].y >= 8 && top - size.h - 10 >= 8 ? candidates[0] : candidates[1];

  return (
    <div
      ref={ref}
      className="mm-follow-bar nodrag nopan"
      style={{
        visibility: outside ? "hidden" : "visible",
        left: chosen.x,
        top: chosen.y,
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.preventDefault()}
    >
      {children}
    </div>
  );
}

function NodeAnchoredOverlay({
  geometry,
  ids,
  canvasRef,
  estimatedWidth = 384,
  estimatedHeight = 46,
  className,
  children,
}: {
  geometry: MindMapGeometry;
  ids: string[];
  canvasRef: React.RefObject<HTMLDivElement | null>;
  estimatedWidth?: number;
  estimatedHeight?: number;
  className?: string;
  children: React.ReactNode;
}) {
  const { x, y, zoom } = useViewport();
  const [canvasDim, setCanvasDim] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const pane = canvasRef.current;
    if (!pane) return;
    const update = () => setCanvasDim({ width: pane.clientWidth, height: pane.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(pane);
    return () => ro.disconnect();
  }, [canvasRef]);

  const bounds = frameBounds(ids, geometry.boxes);
  if (!bounds || canvasDim.width <= 0 || canvasDim.height <= 0) return null;

  const left = bounds.x * zoom + x;
  const right = (bounds.x + bounds.w) * zoom + x;
  const top = bounds.y * zoom + y;
  const bottom = (bounds.y + bounds.h) * zoom + y;
  const outside = right < 0 || left > canvasDim.width || bottom < 0 || top > canvasDim.height;

  const w = Math.min(estimatedWidth, Math.max(180, canvasDim.width - 16));
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const posX = clamp(left, 8, Math.max(8, canvasDim.width - w - 8));
  const preferBelow = bottom + 10 + estimatedHeight <= canvasDim.height - 8;
  const posY = preferBelow
    ? clamp(bottom + 10, 8, Math.max(8, canvasDim.height - estimatedHeight - 8))
    : clamp(top - estimatedHeight - 10, 8, Math.max(8, canvasDim.height - estimatedHeight - 8));

  return (
    <div
      className={`mm-anchored-overlay nodrag nopan${className ? ` ${className}` : ""}`}
      style={{
        visibility: outside ? "hidden" : "visible",
        left: posX,
        top: posY,
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}

function ZoomPanel({
  showMiniMap,
  onToggleMiniMap,
}: {
  showMiniMap: boolean;
  onToggleMiniMap: () => void;
}) {
  const flow = useReactFlow();
  const { zoom } = useViewport();
  return (
    <Panel position="top-right" className="mm-zoom-panel">
      <button
        type="button"
        className="icon-btn-sm"
        title="缩小"
        onClick={() => void flow.zoomOut({ duration: 120 })}
      >
        <Minus size={12} />
      </button>
      <button
        type="button"
        className="mm-zoom-pct"
        title="恢复 100% 缩放"
        onClick={() => void flow.zoomTo(1, { duration: 120 })}
      >
        {Math.round(zoom * 100)}%
      </button>
      <button
        type="button"
        className="icon-btn-sm"
        title="放大"
        onClick={() => void flow.zoomIn({ duration: 120 })}
      >
        <Plus size={12} />
      </button>
      <button
        type="button"
        className="icon-btn-sm"
        title="适应画布"
        onClick={() => void flow.fitView({ padding: 0.2, minZoom: 0.2, maxZoom: 1.15, duration: 180 })}
      >
        <Scan size={12} />
      </button>
      <button
        type="button"
        className={`icon-btn-sm ${showMiniMap ? "active" : ""}`}
        title={showMiniMap ? "隐藏小地图" : "显示小地图"}
        onClick={onToggleMiniMap}
      >
        <MapIcon size={12} />
      </button>
    </Panel>
  );
}

function MindMapInner({
  filePath,
  relativePath,
  fileName,
  projectRoot = null,
  rawContent,
  compact = false,
  initialMode = "read",
  fileActions,
  onBack,
  backLabel = "返回文件列表",
  onSave,
  onDirtyChange,
  onAnchorChange,
  onAskAiForBranch,
  onAskHere,
  onCreateFromMap,
  onOpenLocalFile,
  onOpenWebUrl,
  aiDrafts = [],
  inlineAiStatus = null,
  onOpenInlineAiReply,
  onResolveAiDraft,
}: Props) {
  const flow = useReactFlow();
  const [doc, setDoc] = useState<MindMapDocument>(() =>
    parseMindMapJson(rawContent, fileName.replace(/\.(mindmap|vmap|mm)\.json$/i, ""))
  );
  const [editMode, setEditMode] = useState(initialMode);
  const recovery = useEditorDraft(filePath, "map", rawContent);
  const recoveryPending = !!recovery.candidate || recovery.checking;
  const editing = editMode === "edit" && !recoveryPending;
  const liveDoc = useRef(doc);
  const disk = useRef(rawContent);
  const pendingSave = useRef<string | null>(null);
  const [readFolds, setReadFolds] = useState<Record<string, boolean>>({});
  const [past, setPast] = useState<MindMapDocument[]>([]);
  const [future, setFuture] = useState<MindMapDocument[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  const [selected, setSelected] = useState<string[]>([doc.rootId]);
  const [typing, setTyping] = useState<{ id: string; text: string } | null>(null);
  // One undo step for all keystrokes in a node name or relation caption.
  const textStart = useRef<{ doc: MindMapDocument; dirty: boolean; future: MindMapDocument[] } | null>(null);
  const selectionRangeRef = useRef<{ start: number; end: number } | null>(null);
  const [noteId, setNoteId] = useState<string | null>(null);
  const noteChangedRef = useRef(false);
  const [relation, setRelation] = useState<RelationSelection | null>(null);
  const inlineField = typing ? "node:" + typing.id : relation?.point ? relation.kind + ":" + relation.id : null;
  useLayoutEffect(() => { textStart.current = null; }, [inlineField]);
  const [mode, setMode] = useState<InteractionMode>(null);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ModalDialog>(null);
  const [dialogValue, setDialogValue] = useState("");
  const [dialogError, setDialogError] = useState("");
  const [analysisScope, setAnalysisScope] = useState<"map" | "branch">("map");
  const [notice, setNotice] = useState<string | null>(null);
  const [showMiniMap, setShowMiniMap] = useState(!compact);
  const [exporting, setExporting] = useState(false);
  const [aiReviewExpanded, setAiReviewExpanded] = useState(true);
  const [selectedDiffIds, setSelectedDiffIds] = useState<Set<string>>(new Set());
  const [applyingDraft, setApplyingDraft] = useState(false);
  const [followSubmenu, setFollowSubmenu] = useState<"color" | "highlight" | "more" | null>(null);
  const [inlineRewriteIds, setInlineRewriteIds] = useState<string[] | null>(null);
  const [localAiAnchorIds, setLocalAiAnchorIds] = useState<string[] | null>(null);
  const aiReviewPanelRef = useRef<HTMLDivElement | null>(null);

  const activeAiDraft = aiDrafts[0] ?? null;
  const effectiveAiStatus = useMemo<DocumentAiStatus | null>(() => {
    if (inlineAiStatus) return inlineAiStatus;
    if (aiDrafts.length > 0) return { phase: "ready", count: aiDrafts.length };
    return null;
  }, [inlineAiStatus, aiDrafts.length]);

  useEffect(() => {
    if (!effectiveAiStatus) setLocalAiAnchorIds(null);
  }, [effectiveAiStatus]);

  useEffect(() => {
    setFollowSubmenu(null);
  }, [selected, editing]);
  const parsedDiffItems = useMemo<MindMapDiffItem[]>(
    () => (activeAiDraft ? parseMindMapDraftItems(doc, activeAiDraft.replacement) : []),
    [activeAiDraft, doc]
  );

  useEffect(() => {
    setSelectedDiffIds(new Set(parsedDiffItems.map((it) => it.id)));
    if (activeAiDraft) setAiReviewExpanded(true);
  }, [activeAiDraft?.draftId, parsedDiffItems.length]);

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const boxStartRef = useRef<{ x: number; y: number } | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const imageTargetIdRef = useRef<string | null>(null);

  useEffect(() => { setEditMode(initialMode); }, [initialMode]);
  useEffect(() => {
    if (disk.current === rawContent) return;
    disk.current = rawContent;
    if (pendingSave.current === rawContent) return;
    if (dirty) return;
    const parsed = parseMindMapJson(rawContent, fileName);
    liveDoc.current = parsed;
    setDoc(parsed);
    setPast([]);
    setFuture([]);
    setSelected([parsed.rootId]);
    setTyping(null);
    setNoteId(null);
    setRelation(null);
    setMode(null);
    setReadFolds({});
  }, [rawContent, fileName, dirty]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, rawContent, onDirtyChange]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 3200);
    return () => window.clearTimeout(t);
  }, [notice]);

  // Close menus on outside click (allow clicks inside dropdown menu items to fire!)
  useEffect(() => {
    if (!openMenu) return;
    const close = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".mm-dropdown-wrap")) return;
      setOpenMenu(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [openMenu]);

  const primaryNodeId = selected[0] ?? doc.rootId;
  const primaryNode: MindMapNode | null = doc.nodes[primaryNodeId] ?? doc.nodes[doc.rootId] ?? null;

  useEffect(() => {
    if (!primaryNode) {
      onAnchorChange(null);
      return;
    }
    const path = getNodePathLabels(doc, primaryNode.id);
    const summary = serializeMindMapToPlaybook(doc, selected.length > 0 ? selected : [primaryNode.id]);
    onAnchorChange({ nodeId: primaryNode.id, nodePath: path, summary });
  }, [doc, primaryNode, selected, onAnchorChange]);

  const remember = useCallback((next: MindMapDocument) => {
    liveDoc.current = next;
    setDoc(next);
    recovery.record(JSON.stringify(next, null, 2));
    setDirty(true);
  }, [recovery.record]);

  const commitDoc = useCallback((next: MindMapDocument, recordHistory = true) => {
    const previous = liveDoc.current;
    if (next === previous) return;
    if (recordHistory) {
      setPast((p) => [...p.slice(-29), previous]);
      setFuture([]);
    }
    remember({ ...next, updatedAt: new Date().toISOString() });
  }, [remember]);

  const updateNode = useCallback(
    (base: MindMapDocument, nodeId: string, updater: (n: MindMapNode) => MindMapNode): MindMapDocument => {
      const target = base.nodes[nodeId];
      if (!target) return base;
      const updated = updater(target);
      return {
        ...base,
        title: nodeId === base.rootId ? updated.label : base.title,
        nodes: { ...base.nodes, [nodeId]: updated },
      };
    },
    []
  );

  const changeInlineText = useCallback((next: MindMapDocument) => {
    const first = !textStart.current;
    if (first) textStart.current = { doc: liveDoc.current, dirty, future };
    commitDoc(next, first);
  }, [commitDoc, dirty, future]);

  const cancelInlineText = useCallback(() => {
    const start = textStart.current;
    if (!start) return;
    textStart.current = null;
    setPast((history) => history[history.length - 1] === start.doc ? history.slice(0, -1) : history);
    setFuture(start.future);
    if (start.dirty) {
      remember(start.doc);
    } else {
      recovery.forget(JSON.stringify(liveDoc.current, null, 2));
      liveDoc.current = start.doc;
      setDoc(start.doc);
      setDirty(false);
    }
  }, [remember, recovery.forget]);

  const flushTypingToDoc = useCallback((): MindMapDocument => {
    if (!typing) return doc;
    const trimmed = typing.text.trim();
    const cur = doc.nodes[typing.id];
    if (!cur || !trimmed || cur.label === trimmed) return doc;
    return updateNode(doc, typing.id, (n) => reviseMindMapText(n, trimmed));
  }, [doc, typing, updateNode]);

  const finishTyping = useCallback(() => {
    if (!typing) return;
    const next = flushTypingToDoc();
    if (next !== doc) changeInlineText(next);
    textStart.current = null;
    setTyping(null);
  }, [typing, flushTypingToDoc, doc, changeInlineText]);

  const cancelTyping = useCallback(() => {
    if (typing) cancelInlineText();
    setTyping(null);
  }, [typing, cancelInlineText]);

  const setTypingText = useCallback(
    (id: string, text: string) => {
      if (typing?.id !== id) return;
      const base = liveDoc.current;
      const trimmed = text.trim();
      if (trimmed && base.nodes[id] && base.nodes[id].label !== trimmed) {
        changeInlineText(updateNode(base, id, (n) => reviseMindMapText(n, trimmed)));
      }
      setTyping({ id, text });
    },
    [typing, changeInlineText, updateNode]
  );

  const startRename = useCallback(
    (id: string) => {
      const target = doc.nodes[id];
      if (!target) return;
      setMode(null);
      setRelation(null);
      setSelected([id]);
      selectionRangeRef.current = null;
      textStart.current = null;
      setTyping({ id, text: target.label });
    },
    [doc.nodes]
  );

  const handleUndo = useCallback(() => {
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    setPast((p) => p.slice(0, -1));
    setFuture((f) => [doc, ...f.slice(0, 29)]);
    remember(prev);
    setTyping(null);
    setRelation(null);
  }, [past, doc, remember]);

  const handleRedo = useCallback(() => {
    if (future.length === 0) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setPast((p) => [...p.slice(-29), doc]);
    remember(next);
    setTyping(null);
    setRelation(null);
  }, [future, doc, remember]);

  const saveNow = useCallback(async () => {
    const finalized = flushTypingToDoc();
    if (!editing || !dirty || saving) return;
    if (finalized !== doc) remember(finalized);
    textStart.current = null;
    setTyping(null);
    setRelation((current) => current?.point ? { ...current, point: null } : current);
    setSaving(true);
    const saved = JSON.stringify(finalized, null, 2);
    pendingSave.current = saved;
    try {
      await onSave(saved);
      if (liveDoc.current === finalized) {
        recovery.forget(saved);
        setDirty(false);
      }
      setNotice("思维导图已保存");
    } catch (error) {
      pendingSave.current = null;
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [flushTypingToDoc, doc, editing, dirty, saving, remember, onSave, recovery.forget]);

  const addNode = useCallback(
    (asSibling: boolean) => {
      const target = primaryNode;
      if (!target) return;
      if (asSibling && !target.parentId) {
        startRename(target.id);
        return;
      }
      const base = flushTypingToDoc();
      const parentId = asSibling ? target.parentId! : target.id;
      const parent = base.nodes[parentId];
      if (!parent) return;

      const newId = makeId("n");
      const label = asSibling ? "同级主题" : "子主题";
      const nextChildren = [...parent.children];
      if (asSibling) {
        const idx = nextChildren.indexOf(target.id);
        nextChildren.splice(idx >= 0 ? idx + 1 : nextChildren.length, 0, newId);
      } else {
        nextChildren.push(newId);
      }

      const nextDoc: MindMapDocument = {
        ...base,
        nodes: {
          ...base.nodes,
          [parentId]: { ...parent, collapsed: false, children: nextChildren },
          [newId]: { id: newId, label, parentId, children: [] },
        },
      };
      commitDoc(nextDoc);
      setSelected([newId]);
      selectionRangeRef.current = null;
      setTyping({ id: newId, text: label });
    },
    [primaryNode, flushTypingToDoc, commitDoc, startRename]
  );

  const removeSelectedNodes = useCallback(() => {
    if (selected.length === 0) return;
    if (selected.includes(doc.rootId)) {
      setNotice("中心主题需要保留，可以直接双击编辑名称。");
      return;
    }
    const dropped = collectBranchIds(doc, selected);
    const nextNodes: Record<string, MindMapNode> = {};
    for (const [id, n] of Object.entries(doc.nodes)) {
      if (dropped.has(id)) continue;
      nextNodes[id] = { ...n, children: n.children.filter((cid) => !dropped.has(cid)) };
    }
    const nextLinks = doc.links.filter((l) => !dropped.has(l.from) && !dropped.has(l.to));
    const nextFrames = doc.frames
      .map((f) => ({ ...f, ids: f.ids.filter((id) => !dropped.has(id)) }))
      .filter((f) => f.ids.length >= 2);
    const fallbackSel = primaryNode?.parentId && !dropped.has(primaryNode.parentId) ? primaryNode.parentId : doc.rootId;

    commitDoc({ ...doc, nodes: nextNodes, links: nextLinks, frames: nextFrames });
    setSelected([fallbackSel]);
    setTyping(null);
    setMode(null);
  }, [selected, doc, primaryNode, commitDoc]);

  const toggleFold = useCallback(
    (id: string) => {
      const base = flushTypingToDoc();
      const target = base.nodes[id];
      if (!target || target.children.length === 0) return;
      if (!editing) {
        setReadFolds((previous) => ({ ...previous, [id]: !(previous[id] ?? target.collapsed) }));
        return;
      }
      const hidden = collectBranchIds(base, [id]);
      hidden.delete(id);
      commitDoc(updateNode(base, id, (n) => ({ ...n, collapsed: !n.collapsed })));
      setTyping(null);
      setSelected((prev) => (prev.some((sid) => hidden.has(sid)) ? [id] : prev));
    },
    [flushTypingToDoc, commitDoc, updateNode, editing]
  );

  const paintMarks = useCallback(
    (prop: "color" | "highlight", colorValue: string) => {
      const base = flushTypingToDoc();
      const selRange = selectionRangeRef.current;
      const nextNodes = { ...base.nodes };
      for (const id of selected) {
        const n = nextNodes[id];
        if (!n) continue;
        const partial = typing?.id === id && selRange && selRange.end > selRange.start;
        const marks = Array.from({ length: n.label.length }, (_, idx) => {
          const old = n.marks?.[idx] ?? {};
          const shouldApply = !partial || (idx >= selRange.start && idx < selRange.end);
          if (!shouldApply) return old.color || old.highlight ? old : null;
          const nextMark = { ...old, [prop]: colorValue || undefined };
          return nextMark.color || nextMark.highlight ? nextMark : null;
        });
        nextNodes[id] = { ...n, marks: marks.some(Boolean) ? marks : undefined };
      }
      commitDoc({ ...base, nodes: nextNodes });
      setTyping(null);
    },
    [flushTypingToDoc, selected, typing, commitDoc]
  );

  const addFrameForIds = useCallback(
    (ids: string[]) => {
      const unique = Array.from(new Set(ids)).filter((id) => Boolean(doc.nodes[id]));
      if (unique.length < 2) return;
      const frameId = makeId("frame");
      const base = flushTypingToDoc();
      commitDoc({
        ...base,
        frames: [...base.frames, { id: frameId, name: "", ids: unique }],
      });
      setTyping(null);
      setMode(null);
      setSelected([]);
      setRelation({ kind: "frame", id: frameId, point: null });
      setNotice("已添加外框分组（双击外框边线可编辑名称，按 Delete 可移除）");
    },
    [doc.nodes, flushTypingToDoc, commitDoc]
  );

  const changeCaption = useCallback((text: string) => {
    if (!relation?.point) return;
    const base = liveDoc.current;
    const label = text.trim().slice(0, 60);
    if (relation.kind === "frame") {
      const frame = base.frames.find((f) => f.id === relation.id);
      if (frame && frame.name !== label) {
        changeInlineText({ ...base, frames: base.frames.map((f) => f === frame ? { ...f, name: label } : f) });
      }
    } else if (relation.kind === "link") {
      const link = base.links.find((l) => l.id === relation.id);
      if (link && (link.label ?? "") !== label) {
        changeInlineText({ ...base, links: base.links.map((l) => l === link ? { ...l, label: label || undefined } : l) });
      }
    } else if ((base.nodes[relation.id]?.branchLabel ?? "") !== label) {
      changeInlineText(updateNode(base, relation.id, (n) => ({ ...n, branchLabel: label || undefined })));
    }
  }, [relation, changeInlineText, updateNode]);

  const finishCaption = useCallback((cancel: boolean) => {
    if (cancel) cancelInlineText();
    textStart.current = null;
    setRelation((current) => current ? { ...current, point: null } : current);
  }, [cancelInlineText]);

  const removeActiveRelation = useCallback(() => {
    if (!relation || relation.kind === "branch") return;
    if (relation.kind === "link") {
      commitDoc({ ...doc, links: doc.links.filter((l) => l.id !== relation.id) });
    } else if (relation.kind === "frame") {
      commitDoc({ ...doc, frames: doc.frames.filter((f) => f.id !== relation.id) });
    }
    setRelation(null);
  }, [relation, doc, commitDoc]);

  const handleImportImage = useCallback(
    (file?: File) => {
      const targetId = imageTargetIdRef.current;
      if (!file || !targetId) return;
      if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type) || file.size > 10_000_000) {
        setNotice("请选择 10 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string") return;
        const dataUrl = reader.result;
        if (projectRoot && window.veloom?.files?.saveImageAsset) {
          void window.veloom.files
            .saveImageAsset({
              projectRoot,
              fileName: file.name || "image.png",
              mimeType: file.type || "image/png",
              dataBase64: dataUrl,
              documentPath: filePath,
            })
            .then((saved) => {
              commitDoc(
                updateNode(liveDoc.current, targetId, (n) => ({
                  ...n,
                  image: saved.relativePath,
                  imageName: file.name,
                }))
              );
              setNotice(`已保存节点图片至 ${saved.relativePath}`);
            })
            .catch(() => {
              commitDoc(
                updateNode(liveDoc.current, targetId, (n) => ({
                  ...n,
                  image: dataUrl,
                  imageName: file.name,
                }))
              );
              setNotice(`已为节点插入图片：${file.name}`);
            });
          return;
        }
        commitDoc(
          updateNode(liveDoc.current, targetId, (n) => ({
            ...n,
            image: dataUrl,
            imageName: file.name,
          }))
        );
        setNotice(`已为节点插入图片：${file.name}`);
      };
      reader.readAsDataURL(file);
    },
    [commitDoc, filePath, projectRoot, updateNode]
  );

  const handleExport = useCallback(
    async (format: MindMapExportFormat) => {
      setOpenMenu(null);
      setExporting(true);
      try {
        const finalized = flushTypingToDoc();
        const res = await exportMindMapToFile(finalized, format, { projectRoot, filePath });
        if (res.ok && res.savedPath) {
          setNotice(`已导出到：${res.savedPath.split("/").pop()}`);
        } else if (!res.canceled && res.error) {
          setNotice(`导出失败：${res.error}`);
        }
      } catch (err) {
        setNotice(`导出失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setExporting(false);
      }
    },
    [filePath, flushTypingToDoc, projectRoot]
  );

  // Keyboard shortcuts aligned with evercalc-next
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.isComposing ||
        !surfaceRef.current?.getClientRects().length ||
        !(e.target instanceof globalThis.Node) ||
        !surfaceRef.current?.contains(e.target)
      ) {
        return;
      }
      const targetEl = e.target as HTMLElement | null;
      const inEditable = Boolean(targetEl?.matches("input, textarea, [contenteditable='true']"));

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!dialog) void saveNow();
        return;
      }
      if (dialog) {
        if (e.key === "Escape") setDialog(null);
        return;
      }
      if (e.key === "Escape") {
        setRelation(null);
        setMode(null);
        setOpenMenu(null);
        setFollowSubmenu(null);
        setInlineRewriteIds(null);
        setNoteId(null);
        cancelTyping();
        return;
      }
      if (inEditable || !editing) return;

      if (relation && (e.key === "Delete" || e.key === "Backspace")) {
        e.preventDefault();
        removeActiveRelation();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (selected.length === 0) return;

      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        addNode(false);
      } else if (e.key === "Enter" && !mode) {
        e.preventDefault();
        addNode(true);
      } else if (e.key === "F2" && primaryNode) {
        e.preventDefault();
        startRename(primaryNode.id);
      } else if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        removeSelectedNodes();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    dialog,
    editing,
    saveNow,
    cancelTyping,
    relation,
    removeActiveRelation,
    handleRedo,
    handleUndo,
    selected,
    addNode,
    mode,
    primaryNode,
    startRename,
    removeSelectedNodes,
  ]);

  // Compute exact 5-layout geometry + ReactFlow nodes & custom SVG edges
  const geometry = useMemo(() => {
    if (editing || !Object.keys(readFolds).length) return layoutMindMap(doc);
    const nodes = { ...doc.nodes };
    for (const [id, collapsed] of Object.entries(readFolds)) {
      if (nodes[id]) nodes[id] = { ...nodes[id], collapsed };
    }
    return layoutMindMap({ ...doc, nodes });
  }, [doc, editing, readFolds]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void flow.fitView({ padding: 0.2, minZoom: 0.2, maxZoom: 1.15, duration: 160 });
    }, 30);
    return () => window.clearTimeout(timer);
  }, [doc.layout, filePath, flow]);

  const flowNodes = useMemo<Node<TopicNodeData>[]>(() => {
    return Array.from(geometry.boxes.values()).map((box) => ({
      id: box.node.id,
      type: "topic",
      position: { x: box.x - box.w / 2, y: box.y - box.h / 2 },
      width: box.w,
      height: box.h,
      initialWidth: box.w,
      initialHeight: box.h,
      selected: false,
      draggable: false,
      selectable: false,
      data: { box },
    }));
  }, [geometry]);

  const flowEdges = useMemo<Edge<WireEdgeData>[]>(() => {
    const list: Edge<WireEdgeData>[] = geometry.branches.map((edge) => ({
      id: `br:${edge.id}`,
      source: edge.p.node.id,
      target: edge.b.node.id,
      type: "wire",
      data: {
        path: branchPath(edge, doc.edgeStyle),
        color: branchColor(doc, edge.b.branch),
        depth: edge.b.depth,
        cross: false,
        relationKind: "branch",
        relationId: edge.b.node.id,
        label: edge.b.node.branchLabel,
      },
    }));

    for (const l of doc.links) {
      const a = geometry.boxes.get(l.from);
      const b = geometry.boxes.get(l.to);
      if (!a || !b) continue;
      list.push({
        id: `lk:${l.id}`,
        source: l.from,
        target: l.to,
        type: "wire",
        data: {
          path: crossPath(a, b, doc.edgeStyle),
          color: "var(--vl-ink-2)",
          depth: 2,
          cross: true,
          relationKind: "link",
          relationId: l.id,
          label: l.label,
        },
      });
    }
    return list;
  }, [geometry, doc]);

  const handleNodeClick = useCallback(
    (e: React.MouseEvent, rfNode: Node) => {
      const id = rfNode.id;
      setRelation(null);
      setOpenMenu(null);
      if (typing && typing.id !== id) finishTyping();

      if (mode?.kind === "link") {
        if (id === mode.from) {
          setNotice("请点击另一个不同的节点进行连接。");
          return;
        }
        const exists = doc.links.some(
          (l) => (l.from === mode.from && l.to === id) || (l.from === id && l.to === mode.from)
        );
        if (exists) {
          setNotice("这两个节点之间已存在跨节点连接线。");
          return;
        }
        commitDoc({
          ...doc,
          links: [...doc.links, { id: makeId("link"), from: mode.from, to: id }],
        });
        setMode(null);
        setSelected([id]);
        setNotice("已创建跨节点连接线（双击连线可加标注，选中按 Delete 可移除）");
        return;
      }

      if (e.shiftKey || mode?.kind === "frame") {
        setSelected((prev) => (prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id]));
      } else {
        setSelected([id]);
      }
    },
    [typing, finishTyping, mode, doc, commitDoc]
  );

  const handleEdgeClick = useCallback(
    (e: React.MouseEvent, edge: Edge<WireEdgeData>, editCaption: boolean) => {
      e.stopPropagation();
      if (mode || !edge.data || !editing) return;
      finishTyping();
      setSelected([]);
      setOpenMenu(null);
      const mid = pathMidpoint(edge.data.path);
      setRelation({
        kind: edge.data.relationKind,
        id: edge.data.relationId,
        point: editCaption ? mid : null,
      });
    },
    [mode, finishTyping, editing]
  );

  const handleFrameClick = useCallback(
    (e: React.MouseEvent, frameId: string, editCaption: boolean) => {
      e.stopPropagation();
      if (mode || !editing) return;
      finishTyping();
      setSelected([]);
      setOpenMenu(null);
      const frame = doc.frames.find((f) => f.id === frameId);
      const b = frame ? frameBounds(frame.ids, geometry.boxes) : null;
      setRelation({
        kind: "frame",
        id: frameId,
        point: editCaption && b ? { x: b.x + b.w / 2, y: b.y - 20 } : null,
      });
    },
    [mode, finishTyping, doc.frames, geometry.boxes, editing]
  );

  const canvasApi = useMemo<CanvasApi>(
    () => ({
      doc, editing,
      selected,
      typing,
      noteId,
      relation,
      mode,
      recordRange: (start, end) => {
        if (start !== null && end !== null) {
          selectionRangeRef.current = { start, end };
        }
      },
      setTypingText,
      finishTyping,
      cancelTyping,
      startRename,
      toggleFold,
      openNote: (id) => {
        finishTyping();
        noteChangedRef.current = false;
        setNoteId(id);
      },
      closeNote: () => setNoteId(null),
      changeNote: (id, text) => {
        commitDoc(
          updateNode(doc, id, (n) => ({ ...n, note: text || undefined })),
          !noteChangedRef.current
        );
        noteChangedRef.current = true;
      },
      changeCaption,
      finishCaption,
      resolveImageSrc: (raw) => {
        if (!raw) return "";
        if (/^(?:data:|https?:|veloom-media:|blob:)/i.test(raw.trim())) return raw;
        if (projectRoot) {
          const absPath = resolveMindMapImageAbsPath(raw, filePath, projectRoot);
          if (absPath) return buildLocalMediaUrl(projectRoot, absPath);
        }
        return raw;
      },
      openUrl: (url) => {
        if (onOpenWebUrl) onOpenWebUrl(url);
        else void window.veloom.files.openExternalUrl(url);
      },
      openFileRef: (n) => {
        const refs = getNodeFileRefs(n);
        if (refs.length === 0) return;
        if (refs.length === 1 && refs[0].kind === "file" && onOpenLocalFile) {
          const target = refs[0].target.trim();
          if (target.startsWith("/") && projectRoot && target.startsWith(`${projectRoot.replace(/\/+$/, "")}/`)) {
            onOpenLocalFile(target);
            return;
          }
          if (!target.startsWith("/") && projectRoot) {
            const absPath = `${projectRoot.replace(/\/+$/, "")}/${target.replace(/^\.\//, "")}`;
            onOpenLocalFile(absPath);
            return;
          }
        }
        setDialog({ kind: "fileView", nodeId: n.id, nodeName: n.label, refs });
      },
      saveNow: () => void saveNow(),
    }),
    [
      doc, editing,
      filePath,
      projectRoot,
      selected,
      typing,
      noteId,
      relation,
      mode,
      setTypingText,
      finishTyping,
      cancelTyping,
      startRename,
      toggleFold,
      commitDoc,
      updateNode,
      changeCaption,
      finishCaption,
      onOpenWebUrl,
      onOpenLocalFile,
      saveNow,
    ]
  );

  function openLinkDialog(kind: "url" | "filePath") {
    if (!primaryNode) return;
    setOpenMenu(null);
    setDialogError("");
    setDialogValue(kind === "url" ? primaryNode.url ?? "" : "");
    setDialog({ kind, nodeId: primaryNode.id });
  }

  function toggleNodeFileRef(nodeId: string, ref: MindMapRef) {
    const base = flushTypingToDoc();
    const targetNode = base.nodes[nodeId];
    if (!targetNode) return;
    const current = getNodeFileRefs(targetNode);
    const exists = current.some((r) => r.kind === ref.kind && r.target === ref.target);
    const next = exists
      ? current.filter((r) => !(r.kind === ref.kind && r.target === ref.target))
      : [...current, ref];
    commitDoc(updateNode(base, nodeId, (n) => withNodeFileRefs(n, next)));
  }

  function addPickedRefsToNode(nodeId: string, items: PickedAttachmentItem[]) {
    if (items.length === 0) return;
    const base = flushTypingToDoc();
    const targetNode = base.nodes[nodeId];
    if (!targetNode) return;
    const current = getNodeFileRefs(targetNode);
    const added: MindMapRef[] = items.map((item) => ({
      kind: item.kind,
      label: item.label,
      target: item.target,
    }));
    commitDoc(updateNode(base, nodeId, (n) => withNodeFileRefs(n, [...current, ...added])));
    setNotice(`已为节点挂载 ${added.length} 份附件`);
  }

  function openSingleRef(ref: MindMapRef) {
    if (ref.kind === "url") {
      if (onOpenWebUrl) onOpenWebUrl(ref.target);
      else void window.veloom.files.openExternalUrl(ref.target);
      return;
    }
    if (ref.kind === "file") {
      const target = ref.target.trim();
      if (onOpenLocalFile && projectRoot && target.startsWith(`${projectRoot.replace(/\/+$/, "")}/`)) {
        setDialog(null);
        onOpenLocalFile(target);
        return;
      }
      if (onOpenLocalFile && !target.startsWith("/") && projectRoot) {
        const absPath = `${projectRoot.replace(/\/+$/, "")}/${target.replace(/^\.\//, "")}`;
        setDialog(null);
        onOpenLocalFile(absPath);
        return;
      }
      if (target.startsWith("/") && projectRoot && typeof window.veloom?.files?.revealInFinder === "function") {
        void window.veloom.files.revealInFinder(target, projectRoot).catch(() => {
          void navigator.clipboard?.writeText(target);
          setNotice("已复制文件路径");
        });
        return;
      }
    }
    void navigator.clipboard?.writeText(ref.target);
    setNotice("已复制文件路径");
  }

  function submitUrlOrFileDialog() {
    if (!dialog || dialog.kind !== "url") return;
    const trimmed = dialogValue.trim();
    if (!trimmed) {
      setDialogError("请输入有效地址");
      return;
    }
    try {
      const u = new URL(trimmed);
      if (!["http:", "https:"].includes(u.protocol)) throw new Error();
    } catch {
      setDialogError("请输入以 https:// 或 http:// 开头的网页地址");
      return;
    }
    const base = flushTypingToDoc();
    commitDoc(
      updateNode(base, dialog.nodeId, (n) => ({
        ...n,
        url: trimmed,
      }))
    );
    setTyping(null);
    setDialog(null);
  }

  const triggerCreateFromMap = useCallback(
    async (scopeNodeIds?: string[]) => {
      if (!onCreateFromMap) return;
      finishTyping();
      if (dirty) {
        await saveNow();
      }
      onCreateFromMap(scopeNodeIds);
    },
    [dirty, finishTyping, onCreateFromMap, saveNow]
  );

  const submitInlineNodeRewrite = useCallback(
    (nodeIds: string[], instruction: string) => {
      const trimmed = instruction.trim();
      if (!trimmed || nodeIds.length === 0) return;
      const base = flushTypingToDoc();
      const outlineText = serializeMindMapToPlaybook(base, nodeIds);
      const scopeLabel = `所选 ${nodeIds.length} 个节点`;
      const idIndex = Object.values(base.nodes)
        .slice(0, 80)
        .map((n) => `${n.id}: ${n.label}`)
        .join(" | ");

      onAskAiForBranch(
        `基于思维导图 \`${relativePath}\`（范围：${scopeLabel}，根节点 ID：\`${base.rootId}\`，选中节点 ID：${nodeIds.join(", ")}）：\n\n\`\`\`markdown\n${outlineText.slice(0, 3000)}\n\`\`\`\n\n节点 ID 索引：${idIndex.slice(0, 1200)}\n\n用户指令：${trimmed}\n\n（如需直接修改或扩充导图结构，请优先调用 \`veloom_propose_mindmap_edit\` 工具提交结构化增改删操作，便于我在导图画布中逐项勾选采纳。）`
      );
      setInlineRewriteIds(null);
      setLocalAiAnchorIds([...nodeIds]);
    },
    [flushTypingToDoc, onAskAiForBranch, relativePath]
  );

  function submitAiPromptDialog() {
    if (!dialogValue.trim()) return;
    const scopeIds =
      dialog?.kind === "aiRewrite"
        ? dialog.nodeIds
        : analysisScope === "branch" && selected.length > 0
          ? selected
          : undefined;
    const outlineText = serializeMindMapToPlaybook(doc, scopeIds);
    const scopeLabel =
      dialog?.kind === "aiRewrite"
        ? `所选 ${dialog.nodeIds.length} 个节点`
        : analysisScope === "branch" && selected.length > 0
          ? "所选分支"
          : "整张导图";

    const idIndex = Object.values(doc.nodes)
      .slice(0, 80)
      .map((n) => `${n.id}: ${n.label}`)
      .join(" | ");

    onAskAiForBranch(
      `基于思维导图 \`${relativePath}\`（范围：${scopeLabel}，根节点 ID：\`${doc.rootId}\`${
        scopeIds && scopeIds.length > 0 ? `，选中节点 ID：${scopeIds.join(", ")}` : ""
      }）：\n\n\`\`\`markdown\n${outlineText.slice(0, 3000)}\n\`\`\`\n\n节点 ID 索引：${idIndex.slice(0, 1200)}\n\n用户指令：${dialogValue.trim()}\n\n（如需直接修改或扩充导图结构，请优先调用 \`veloom_propose_mindmap_edit\` 工具提交结构化增改删操作，便于我在导图画布中逐项勾选采纳。）`
    );
    setDialog(null);
  }

  async function handleApplySelectedAiDraft() {
    if (!activeAiDraft) return;
    setApplyingDraft(true);
    try {
      const base = flushTypingToDoc();
      let nextDoc: MindMapDocument;
      if (parsedDiffItems.length > 0) {
        if (selectedDiffIds.size === 0) {
          setNotice("请至少勾选一项修订后再采纳");
          return;
        }
        nextDoc = applySelectedMindMapDiffs(base, parsedDiffItems, selectedDiffIds);
      } else {
        nextDoc = parseMindMapJson(activeAiDraft.replacement, base.title);
      }
      const nextJson = JSON.stringify(nextDoc, null, 2);
      const before = liveDoc.current;
      pendingSave.current = nextJson;
      if (onResolveAiDraft) {
        await onResolveAiDraft(activeAiDraft.draftId, true, nextJson);
      } else {
        await onSave(nextJson);
      }
      if (liveDoc.current === before) {
        recovery.forget(JSON.stringify(before, null, 2));
        liveDoc.current = nextDoc;
        setDoc(nextDoc);
        setDirty(false);
      }
      setNotice(
        parsedDiffItems.length > 0
          ? `已采纳 ${selectedDiffIds.size} 项导图修订并保存`
          : "已采纳 AI 导图修订并保存"
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setApplyingDraft(false);
    }
  }

  async function handleRejectActiveAiDraft() {
    if (!activeAiDraft) return;
    setApplyingDraft(true);
    try {
      if (onResolveAiDraft) {
        await onResolveAiDraft(activeAiDraft.draftId, false);
      }
      setNotice("已拒绝该条 AI 导图修订建议");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setApplyingDraft(false);
    }
  }

  function openAnalysis() {
    finishTyping();
    setAnalysisScope(selected.length > 0 && !selected.includes(doc.rootId) ? "branch" : "map");
    setDialogValue("按导图结构梳理目标、关键路径与遗漏点，核对引用来源并给出可执行方案。");
    setDialog({ kind: "analysis" });
  }

  const CurrentLayoutIcon = LAYOUT_ICONS[doc.layout] ?? GitFork;
  const currentLayoutName = MINDMAP_LAYOUTS.find(([k]) => k === doc.layout)?.[1] ?? "思维导图";
  const allNodesList = Object.values(doc.nodes);
  const nodeCount = allNodesList.length;
  const imageNodeCount = allNodesList.filter((n) => Boolean(n.image)).length;
  const attachedRefCount = allNodesList.reduce((acc, n) => acc + getNodeFileRefs(n).length, 0);
  const isSingleSelected = selected.length === 1 && Boolean(primaryNode);
  const isMultiSelected = selected.length > 1;

  return (
    <div ref={surfaceRef} tabIndex={-1} className={compact ? "mm-wrap compact" : "mm-wrap"}>
      <header className="editor-header" aria-label="脑图工具栏">
        <div className="editor-header-start">
          {editing ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="返回阅读"
              aria-label="返回阅读"
              onClick={() => {
                finishTyping();
                setMode(null);
                setRelation(null);
                setNoteId(null);
                setOpenMenu(null);
                setEditMode("read");
              }}
            >
              <ArrowLeft size={15} />
            </button>
          ) : onBack ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={backLabel}
              aria-label={backLabel}
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          ) : null}
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={fileName}>
            <GitFork size={14} />
            <strong>{fileName}</strong>
            {dirty && <span className="dp-dirty-dot" title="有未保存修改">●</span>}
          </span>
        </div>
        {editing && <EditorToolStrip className="editor-map-tools" label="更多脑图编辑工具" priority={MINDMAP_TOOL_PRIORITY} labeledThreshold={420}>
          <div className="mm-btn-group">
            <button
              type="button"
              data-tool-id="undo"
              className="mm-ico-btn"
              disabled={past.length === 0}
              title="撤销 (Cmd+Z)"
              onClick={handleUndo}
            >
              <Undo2 size={14} />
            </button>
            <button
              type="button"
              data-tool-id="redo"
              className="mm-ico-btn"
              disabled={future.length === 0}
              title="重做 (Cmd+Shift+Z)"
              onClick={handleRedo}
            >
              <Redo2 size={14} />
            </button>
          </div>

          {/* 5-Layout Switcher Dropdown */}
          <div className="mm-dropdown-wrap" data-tool-id="layout">
            <button
              type="button"
              className={`mm-pill-btn ${openMenu === "layout" ? "open" : ""}`}
              title="切换思维导图结构（5 种布局）"
              onClick={() => setOpenMenu((m) => (m === "layout" ? null : "layout"))}
            >
              <CurrentLayoutIcon size={13} />
              <span>{currentLayoutName}</span>
              <ChevronDown size={12} />
            </button>
            {openMenu === "layout" && (
              <div className="mm-menu-pop">
                {MINDMAP_LAYOUTS.map(([key, label]) => {
                  const IconComp = LAYOUT_ICONS[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`mm-menu-item ${doc.layout === key ? "active" : ""}`}
                      onClick={() => {
                        commitDoc({ ...flushTypingToDoc(), layout: key });
                        setOpenMenu(null);
                      }}
                    >
                      <IconComp size={13} />
                      <span>{label}</span>
                      {doc.layout === key && <Check size={12} className="mm-menu-check" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Wire Style + Rainbow Dropdown */}
          <div className="mm-dropdown-wrap" data-tool-id="wire">
            <button
              type="button"
              className={`mm-pill-btn ${openMenu === "wire" ? "open" : ""}`}
              title="连线形状与彩虹分支配色"
              onClick={() => setOpenMenu((m) => (m === "wire" ? null : "wire"))}
            >
              <Spline size={13} />
              <span>连线</span>
              <ChevronDown size={12} />
            </button>
            {openMenu === "wire" && (
              <div className="mm-menu-pop">
                <button
                  type="button"
                  className={`mm-menu-item ${doc.edgeStyle === "curve" ? "active" : ""}`}
                  onClick={() => {
                    commitDoc({ ...flushTypingToDoc(), edgeStyle: "curve" });
                    setOpenMenu(null);
                  }}
                >
                  <Spline size={13} />
                  <span>平滑曲线</span>
                  {doc.edgeStyle === "curve" && <Check size={12} className="mm-menu-check" />}
                </button>
                <button
                  type="button"
                  className={`mm-menu-item ${doc.edgeStyle === "orthogonal" ? "active" : ""}`}
                  onClick={() => {
                    commitDoc({ ...flushTypingToDoc(), edgeStyle: "orthogonal" });
                    setOpenMenu(null);
                  }}
                >
                  <CornerDownRight size={13} />
                  <span>直角折线</span>
                  {doc.edgeStyle === "orthogonal" && <Check size={12} className="mm-menu-check" />}
                </button>
                <div className="mm-menu-sep" />
                <button
                  type="button"
                  className={`mm-menu-item ${doc.rainbow ? "active" : ""}`}
                  onClick={() => {
                    commitDoc({ ...flushTypingToDoc(), rainbow: !doc.rainbow });
                    setOpenMenu(null);
                  }}
                >
                  <Rainbow size={13} />
                  <span>彩虹分支</span>
                  {doc.rainbow && <Check size={12} className="mm-menu-check" />}
                </button>
              </div>
            )}
          </div>

          {/* Add Child / Sibling */}
          <div className="mm-btn-group">
            <button
              type="button"
              data-tool-id="child"
              className="mm-ico-btn"
              disabled={!isSingleSelected}
              title="添加子主题 (Tab)"
              onClick={() => addNode(false)}
            >
              <CornerDownRight size={14} />
            </button>
            <button
              type="button"
              data-tool-id="sibling"
              className="mm-ico-btn"
              disabled={!isSingleSelected || !primaryNode?.parentId}
              title="添加同级主题 (Enter)"
              onClick={() => addNode(true)}
            >
              <Rows3 size={14} />
            </button>
          </div>

          {/* Color & Highlight */}
          <div className="mm-btn-group">
            <div className="mm-dropdown-wrap" data-tool-id="color">
              <button
                type="button"
                className="mm-ico-btn"
                disabled={selected.length === 0}
                title="节点文字颜色（支持选中局部文字着色）"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setOpenMenu((m) => (m === "color" ? null : "color"))}
              >
                <Palette size={14} />
              </button>
              {openMenu === "color" && (
                <div className="mm-menu-pop">
                  {MINDMAP_INK_COLORS.map(([label, hex]) => (
                    <button
                      key={label}
                      type="button"
                      className="mm-menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        paintMarks("color", hex);
                        setOpenMenu(null);
                      }}
                    >
                      {hex ? (
                        <span className="mm-swatch" style={{ background: hex }} />
                      ) : (
                        <Slash size={12} />
                      )}
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="mm-dropdown-wrap" data-tool-id="highlight">
              <button
                type="button"
                className="mm-ico-btn"
                disabled={selected.length === 0}
                title="节点文字高亮底色"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setOpenMenu((m) => (m === "highlight" ? null : "highlight"))}
              >
                <Highlighter size={14} />
              </button>
              {openMenu === "highlight" && (
                <div className="mm-menu-pop">
                  {MINDMAP_HIGHLIGHTS.map(([label, hex]) => (
                    <button
                      key={label}
                      type="button"
                      className="mm-menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        paintMarks("highlight", hex);
                        setOpenMenu(null);
                      }}
                    >
                      {hex ? (
                        <span className="mm-swatch" style={{ background: hex }} />
                      ) : (
                        <Slash size={12} />
                      )}
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Attachments + Relations (hidden into follow bar if super narrow) */}
          <div className="mm-btn-group">
              <button
                type="button"
                data-tool-id="url"
                className="mm-ico-btn"
                disabled={!isSingleSelected}
                title="插入网页链接"
                onClick={() => openLinkDialog("url")}
              >
                <Link2 size={14} />
              </button>
              <button
                type="button"
                data-tool-id="filePath"
                className="mm-ico-btn"
                disabled={!isSingleSelected}
                title="挂载附件 / 参考文件"
                onClick={() => openLinkDialog("filePath")}
              >
                <Paperclip size={14} />
              </button>
              <button
                type="button"
                data-tool-id="image"
                className="mm-ico-btn"
                disabled={!isSingleSelected}
                title="插入节点图片（≤ 10 MB，保存至 assets/）"
                onClick={() => {
                  if (!primaryNode) return;
                  imageTargetIdRef.current = primaryNode.id;
                  if (imageInputRef.current) {
                    imageInputRef.current.value = "";
                    imageInputRef.current.click();
                  }
                }}
              >
                <ImagePlus size={14} />
              </button>
              <button
                type="button"
                data-tool-id="cross"
                data-active={mode?.kind === "link" || undefined}
                className={`mm-ico-btn ${mode?.kind === "link" ? "active" : ""}`}
                disabled={!isSingleSelected}
                title="跨节点连接线（点击后选择目标节点）"
                onClick={(e) => {
                  if (!primaryNode) return;
                  finishTyping();
                  setMode((cur) =>
                    cur?.kind === "link"
                      ? null
                      : { kind: "link", from: primaryNode.id, pointer: { x: e.clientX, y: e.clientY } }
                  );
                }}
              >
                <Waypoints size={14} />
              </button>
              <button
                type="button"
                data-tool-id="frame"
                data-active={mode?.kind === "frame" || undefined}
                className={`mm-ico-btn ${mode?.kind === "frame" ? "active" : ""}`}
                disabled={selected.length === 0}
                title="外框分组（框选或多选 2 个及以上节点）"
                onClick={() => {
                  finishTyping();
                  if (selected.length >= 2) addFrameForIds(selected);
                  else setMode((cur) => (cur?.kind === "frame" ? null : { kind: "frame" }));
                }}
              >
                <Group size={14} />
              </button>
            </div>
        </EditorToolStrip>}
        <div className="editor-header-actions">
          {effectiveAiStatus && (
            <DocumentAiStatusCapsule
              status={effectiveAiStatus}
              inToolbar
              onBrowseChanges={() => {
                setAiReviewExpanded(true);
                setLocalAiAnchorIds(null);
                window.requestAnimationFrame(() => {
                  aiReviewPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                });
              }}
              onOpenReply={onOpenInlineAiReply}
            />
          )}
          {(() => {
            const exportSubmenu: ToolbarActionItem[] = (["png", "pdf", "html", "markdown"] as const).map((format) => ({
              id: `export-${format}`,
              label: `导出 ${format === "markdown" ? "Markdown" : format.toUpperCase()}`,
              icon: <Download size={14} />,
              disabled: exporting,
              onSelect: () => void handleExport(format),
            }));

            const headerItems: ToolbarActionItem[] = [
              ...(onCreateFromMap
                ? [
                    {
                      id: "create-from-map",
                      label: "以此创作",
                      icon: <Wand2 size={14} />,
                      display: "pill" as const,
                      priority: 10,
                      menuOnly: editing,
                      onSelect: () => { void triggerCreateFromMap(undefined); },
                    },
                  ]
                : []),
              ...(onAskHere
                ? [
                    {
                      id: "ask-here",
                      label: "在此询问",
                      icon: <Sparkles size={14} />,
                      display: "pill" as const,
                      priority: 20,
                      menuOnly: editing,
                      onSelect: onAskHere,
                    },
                  ]
                : []),
              {
                id: "export",
                label: "导出",
                icon: <Download size={14} />,
                menuOnly: true,
                submenu: exportSubmenu,
              },
              {
                id: "keys",
                label: "快捷键",
                icon: <Keyboard size={14} />,
                menuOnly: true,
                onSelect: () => setDialog({ kind: "keys" }),
              },
            ];

            const primaryButton = editing ? (
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary"
                title="保存 (Cmd+S)"
                disabled={!dirty || saving}
                onClick={() => void saveNow()}
              >
                <Save size={14} />
                <span>{saving ? "保存中…" : "保存"}</span>
              </button>
            ) : (
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary"
                title="编辑"
                disabled={recoveryPending}
                onClick={() => setEditMode("edit")}
              >
                <Pencil size={14} />
                <span>编辑</span>
              </button>
            );

            return (
              <ResponsiveToolbarActions
                items={headerItems}
                primary={primaryButton}
                menuLabel="更多脑图操作"
                extraMenuChildren={fileActions}
              />
            );
          })()}
        </div>
      </header>
      {recovery.candidate && <div className="vl-draft-recovery-banner">
        <span>检测到上次未保存的脑图草稿</span>
        <button type="button" className="btn-primary mm-tool-btn" onClick={() => {
          if (!recovery.candidate) return;
          const restored = parseMindMapJson(recovery.candidate.content, fileName);
          remember(restored); setSelected([restored.rootId]); setEditMode("edit");
        }}>恢复草稿</button>
        <button type="button" className="btn-ghost mm-tool-btn" onClick={() => recovery.candidate && recovery.forget(recovery.candidate.content)}>忽略</button>
      </div>}
      {recovery.error && <div role="alert" className="disk-conflict-banner">本地草稿空间不足，请保存脑图以保留修改。</div>}
      {/* Interactive Mode Hint Strip */}
      {mode && (
        <div className="mm-mode-banner">
          <span>
            {mode.kind === "link"
              ? "跨节点连线模式：请点选要连接的目标节点"
              : `外框分组模式：点选要放入同一外框的节点（已选 ${selected.length} 个）`}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            {mode.kind === "frame" && (
              <button
                type="button"
                className="btn-primary mm-tool-btn"
                disabled={selected.length < 2}
                onClick={() => addFrameForIds(selected)}
              >
                添加外框
              </button>
            )}
            <button type="button" className="btn-ghost mm-tool-btn" onClick={() => setMode(null)}>
              取消
            </button>
          </div>
        </div>
      )}

      {/* AI MindMap Structural Revision Review Bar */}
      {activeAiDraft && (
        <div ref={aiReviewPanelRef} className="mm-ai-review-panel" onMouseDown={(e) => e.stopPropagation()}>
          <div className="mm-ai-review-head">
            <div className="mm-ai-review-title">
              <Sparkles size={13} />
              <strong>AI 导图修订建议</strong>
              <span className="pill-tag">
                {parsedDiffItems.length > 0
                  ? `${selectedDiffIds.size} / ${parsedDiffItems.length} 项已选`
                  : "整图更新"}
              </span>
              {aiDrafts.length > 1 && <span className="pill-tag">共 {aiDrafts.length} 批待审</span>}
            </div>
            <div className="mm-ai-review-actions">
              {parsedDiffItems.length > 0 && (
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => setAiReviewExpanded((v) => !v)}
                >
                  <span>{aiReviewExpanded ? "收起明细" : "展开明细"}</span>
                </button>
              )}
              <button
                type="button"
                className="btn-ghost mm-tool-btn"
                disabled={applyingDraft}
                onClick={() => void handleRejectActiveAiDraft()}
              >
                <X size={11} />
                <span>拒绝</span>
              </button>
              <button
                type="button"
                className="btn-primary mm-tool-btn"
                disabled={applyingDraft || (parsedDiffItems.length > 0 && selectedDiffIds.size === 0)}
                onClick={() => void handleApplySelectedAiDraft()}
              >
                <Check size={12} />
                <span>
                  {applyingDraft
                    ? "应用中…"
                    : parsedDiffItems.length > 0
                      ? `采纳所选 (${selectedDiffIds.size})`
                      : "采纳并保存"}
                </span>
              </button>
            </div>
          </div>

          {activeAiDraft.rationale && (
            <div className="mm-ai-review-rationale">{activeAiDraft.rationale}</div>
          )}

          {aiReviewExpanded && parsedDiffItems.length > 0 && (
            <div className="mm-ai-review-list">
              <div className="mm-ai-review-bulk">
                <button
                  type="button"
                  className="mm-status-link"
                  onClick={() => setSelectedDiffIds(new Set(parsedDiffItems.map((it) => it.id)))}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="mm-status-link"
                  onClick={() => setSelectedDiffIds(new Set())}
                >
                  全不选
                </button>
              </div>
              {parsedDiffItems.map((item) => {
                const checked = selectedDiffIds.has(item.id);
                const kindLabel =
                  item.kind === "add_node"
                    ? "新增"
                    : item.kind === "update_node"
                      ? "改名"
                      : item.kind === "update_note"
                        ? "批注"
                        : item.kind === "delete_node"
                          ? "删除"
                          : item.kind === "add_link"
                            ? "连线"
                            : "外框";
                const focusId =
                  item.nodeId && doc.nodes[item.nodeId]
                    ? item.nodeId
                    : item.parentId && doc.nodes[item.parentId]
                      ? item.parentId
                      : null;
                return (
                  <label
                    key={item.id}
                    className={`mm-ai-diff-item ${checked ? "checked" : ""}`}
                    onClick={() => {
                      if (focusId) setSelected([focusId]);
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const next = new Set(selectedDiffIds);
                        if (e.target.checked) next.add(item.id);
                        else next.delete(item.id);
                        setSelectedDiffIds(next);
                      }}
                    />
                    <span className={`mm-ai-diff-badge kind-${item.kind}`}>{kindLabel}</span>
                    <div className="mm-ai-diff-body">
                      <div className="mm-ai-diff-summary">{item.summary}</div>
                      {item.note && (
                        <div className="mm-ai-diff-note">批注：{item.note.slice(0, 120)}</div>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Main Interactive ReactFlow Canvas */}
      <CanvasApiContext.Provider value={canvasApi}>
        <div
          className="mm-canvas"
          ref={canvasRef}
          data-connecting={mode?.kind === "link" || undefined}
          onPointerDownCapture={(e) => {
            if (
              e.button === 0 &&
              !mode &&
              (e.target as HTMLElement | null)?.classList.contains("react-flow__pane")
            ) {
              boxStartRef.current = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
            }
          }}
        >
          {/* Selected Relation Action Strip */}
          {editing && relation && !relation.point && (
            <div className="mm-mode-banner mm-relation-tools">
              <span>
                已选中
                {relation.kind === "frame"
                  ? "外框分组"
                  : relation.kind === "link"
                    ? "跨节点连接线"
                    : "分支连线"}
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => {
                    if (relation.kind === "frame") {
                      const f = doc.frames.find((x) => x.id === relation.id);
                      const b = f ? frameBounds(f.ids, geometry.boxes) : null;
                      if (b) setRelation({ ...relation, point: { x: b.x + b.w / 2, y: b.y - 20 } });
                    } else {
                      const targetEdge = flowEdges.find((e) => e.data?.relationId === relation.id);
                      const mid = targetEdge?.data ? pathMidpoint(targetEdge.data.path) : { x: 0, y: 0 };
                      setRelation({ ...relation, point: mid });
                    }
                  }}
                >
                  <Pencil size={11} />
                  <span>编辑标注</span>
                </button>
                {relation.kind !== "branch" && (
                  <button type="button" className="btn-ghost mm-tool-btn" onClick={removeActiveRelation}>
                    <Trash2 size={11} />
                    <span>删除</span>
                  </button>
                )}
                <button type="button" className="btn-ghost mm-tool-btn" onClick={() => setRelation(null)}>
                  关闭
                </button>
              </div>
            </div>
          )}
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            fitView
            fitViewOptions={{ padding: 0.2, minZoom: 0.2, maxZoom: 1.15 }}
            minZoom={0.15}
            maxZoom={2.2}
            zoomOnDoubleClick={false}
            deleteKeyCode={null}
            selectionKeyCode={null}
            selectionOnDrag={!mode}
            panOnDrag={[1, 2]}
            panOnScroll
            nodesDraggable={false}
            nodesConnectable={false}
            onNodeClick={handleNodeClick}
            onEdgeClick={(e, edge) => handleEdgeClick(e, edge as Edge<WireEdgeData>, false)}
            onEdgeDoubleClick={(e, edge) => handleEdgeClick(e, edge as Edge<WireEdgeData>, true)}
            onSelectionEnd={(e) => {
              const start = boxStartRef.current;
              boxStartRef.current = null;
              if (!start || mode) return;
              const end = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
              const bounds = {
                x: Math.min(start.x, end.x),
                y: Math.min(start.y, end.y),
                width: Math.abs(end.x - start.x),
                height: Math.abs(end.y - start.y),
              };
              if (bounds.width < 6 && bounds.height < 6) return;
              const hitIds = flow.getIntersectingNodes(bounds).map((n) => n.id);
              if (hitIds.length > 0) setSelected(hitIds);
            }}
            onPaneClick={() => {
              finishTyping();
              setOpenMenu(null);
              setFollowSubmenu(null);
              setInlineRewriteIds(null);
              setRelation(null);
              setNoteId(null);
              if (!mode) setSelected([]);
            }}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={18} size={1} color="var(--vl-border)" />
            <ZoomPanel showMiniMap={showMiniMap} onToggleMiniMap={() => setShowMiniMap((v) => !v)} />
            {showMiniMap && (
              <MiniMap
                position="bottom-left"
                pannable
                zoomable
                nodeStrokeWidth={2}
                nodeColor={(n) =>
                  (n.data as TopicNodeData | undefined)?.box?.depth === 0
                    ? "var(--vl-ink)"
                    : "var(--vl-border-strong)"
                }
                maskColor="var(--vl-hover)"
                className="mm-minimap"
              />
            )}

            <FramesAndTimelineOverlay
              doc={doc}
              geometry={geometry}
              selectedFrameId={relation?.kind === "frame" ? relation.id : null}
              onSelectFrame={handleFrameClick}
            />

            {mode?.kind === "link" && (
              <LinkPreviewOverlay
                from={geometry.boxes.get(mode.from)}
                style={doc.edgeStyle}
                initialPointer={mode.pointer}
                canvasRef={canvasRef}
              />
            )}

            {editing && relation?.point && <CaptionFloatingInput key={relation.kind + relation.id} api={canvasApi} />}

            {/* Smart Follow Toolbar on Selected Nodes (aligned with EverCalc final FollowTools) */}
            {editing && !mode && selected.length > 0 && (
              <FollowToolbarOverlay geometry={geometry} ids={selected} canvasRef={canvasRef}>
                <button
                  type="button"
                  className={`mm-follow-btn mm-follow-ai-icon${inlineRewriteIds ? " active" : ""}`}
                  title="AI 改写所选节点"
                  aria-label="AI 改写所选节点"
                  onClick={() => {
                    finishTyping();
                    setFollowSubmenu(null);
                    setInlineRewriteIds((cur) => (cur ? null : [...selected]));
                  }}
                >
                  <Sparkles size={14} />
                </button>
                {onCreateFromMap && (
                  <button
                    type="button"
                    className="mm-follow-btn"
                    title="以所选分支及其中图片、附件为提示词自由创作（PPT / 文档 / HTML 等）"
                    aria-label="以此创作"
                    onClick={() => {
                      setFollowSubmenu(null);
                      const scopeIds = selected.includes(doc.rootId) ? undefined : [...selected];
                      void triggerCreateFromMap(scopeIds);
                    }}
                  >
                    <Wand2 size={14} />
                  </button>
                )}
                <span className="mm-follow-sep" />

                {isMultiSelected ? (
                  <>
                    <span className="mm-follow-count">{selected.length} 个节点</span>
                    <button
                      type="button"
                      className="mm-follow-btn"
                      title="为所选节点添加外框"
                      aria-label="添加外框"
                      onClick={() => {
                        setFollowSubmenu(null);
                        addFrameForIds(selected);
                      }}
                    >
                      <Group size={14} />
                    </button>
                    <div className="mm-follow-menu-wrap">
                      <button
                        type="button"
                        className={`mm-follow-btn${followSubmenu === "color" ? " active" : ""}`}
                        title="节点文字颜色"
                        aria-label="节点文字颜色"
                        onClick={() => setFollowSubmenu((m) => (m === "color" ? null : "color"))}
                      >
                        <Palette size={14} />
                      </button>
                      {followSubmenu === "color" && (
                        <div className="mm-menu-pop mm-follow-pop">
                          {MINDMAP_INK_COLORS.map(([label, hex]) => (
                            <button
                              key={label}
                              type="button"
                              className="mm-menu-item"
                              onClick={() => {
                                paintMarks("color", hex);
                                setFollowSubmenu(null);
                              }}
                            >
                              {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
                              <span>{label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="mm-follow-menu-wrap">
                      <button
                        type="button"
                        className={`mm-follow-btn${followSubmenu === "highlight" ? " active" : ""}`}
                        title="节点文字高亮"
                        aria-label="节点文字高亮"
                        onClick={() => setFollowSubmenu((m) => (m === "highlight" ? null : "highlight"))}
                      >
                        <Highlighter size={14} />
                      </button>
                      {followSubmenu === "highlight" && (
                        <div className="mm-menu-pop mm-follow-pop">
                          {MINDMAP_HIGHLIGHTS.map(([label, hex]) => (
                            <button
                              key={label}
                              type="button"
                              className="mm-menu-item"
                              onClick={() => {
                                paintMarks("highlight", hex);
                                setFollowSubmenu(null);
                              }}
                            >
                              {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
                              <span>{label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <span className="mm-follow-sep" />
                    <button
                      type="button"
                      className="mm-follow-btn"
                      disabled={selected.includes(doc.rootId)}
                      title="删除所选节点"
                      aria-label="删除所选节点"
                      onClick={removeSelectedNodes}
                    >
                      <Trash2 size={14} />
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="mm-follow-btn"
                      title="添加子主题 (Tab)"
                      aria-label="添加子主题"
                      onClick={() => {
                        setFollowSubmenu(null);
                        addNode(false);
                      }}
                    >
                      <CornerDownRight size={14} />
                    </button>
                    <button
                      type="button"
                      className="mm-follow-btn"
                      disabled={!primaryNode?.parentId}
                      title="添加同级主题 (Enter)"
                      aria-label="添加同级主题"
                      onClick={() => {
                        setFollowSubmenu(null);
                        addNode(true);
                      }}
                    >
                      <Rows3 size={14} />
                    </button>

                    <span className="mm-follow-sep" />

                    <div className="mm-follow-menu-wrap">
                      <button
                        type="button"
                        className={`mm-follow-btn${followSubmenu === "color" ? " active" : ""}`}
                        title="文字颜色"
                        aria-label="文字颜色"
                        onClick={() => setFollowSubmenu((m) => (m === "color" ? null : "color"))}
                      >
                        <Palette size={14} />
                      </button>
                      {followSubmenu === "color" && (
                        <div className="mm-menu-pop mm-follow-pop">
                          {MINDMAP_INK_COLORS.map(([label, hex]) => (
                            <button
                              key={label}
                              type="button"
                              className="mm-menu-item"
                              onClick={() => {
                                paintMarks("color", hex);
                                setFollowSubmenu(null);
                              }}
                            >
                              {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
                              <span>{label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="mm-follow-menu-wrap">
                      <button
                        type="button"
                        className={`mm-follow-btn${followSubmenu === "highlight" ? " active" : ""}`}
                        title="高亮底色"
                        aria-label="高亮底色"
                        onClick={() => setFollowSubmenu((m) => (m === "highlight" ? null : "highlight"))}
                      >
                        <Highlighter size={14} />
                      </button>
                      {followSubmenu === "highlight" && (
                        <div className="mm-menu-pop mm-follow-pop">
                          {MINDMAP_HIGHLIGHTS.map(([label, hex]) => (
                            <button
                              key={label}
                              type="button"
                              className="mm-menu-item"
                              onClick={() => {
                                paintMarks("highlight", hex);
                                setFollowSubmenu(null);
                              }}
                            >
                              {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
                              <span>{label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <span className="mm-follow-sep" />

                    <button
                      type="button"
                      className="mm-follow-btn"
                      title="插入网页链接"
                      aria-label="插入网页链接"
                      onClick={() => {
                        setFollowSubmenu(null);
                        openLinkDialog("url");
                      }}
                    >
                      <Link2 size={14} />
                    </button>
                    <button
                      type="button"
                      className="mm-follow-btn"
                      title="挂载附件 / 参考文件"
                      aria-label="挂载附件"
                      onClick={() => {
                        setFollowSubmenu(null);
                        openLinkDialog("filePath");
                      }}
                    >
                      <Paperclip size={14} />
                    </button>
                    <button
                      type="button"
                      className="mm-follow-btn"
                      title="插入节点图片"
                      aria-label="插入节点图片"
                      onClick={() => {
                        if (!primaryNode) return;
                        setFollowSubmenu(null);
                        imageTargetIdRef.current = primaryNode.id;
                        if (imageInputRef.current) {
                          imageInputRef.current.value = "";
                          imageInputRef.current.click();
                        }
                      }}
                    >
                      <ImagePlus size={14} />
                    </button>

                    <span className="mm-follow-sep" />

                    <button
                      type="button"
                      className="mm-follow-btn"
                      title="跨节点连接线"
                      aria-label="跨节点连接线"
                      onClick={(e) => {
                        if (!primaryNode) return;
                        setFollowSubmenu(null);
                        finishTyping();
                        setMode({ kind: "link", from: primaryNode.id, pointer: { x: e.clientX, y: e.clientY } });
                      }}
                    >
                      <Waypoints size={14} />
                    </button>
                    <button
                      type="button"
                      className="mm-follow-btn"
                      title="外框分组"
                      aria-label="外框分组"
                      onClick={() => {
                        setFollowSubmenu(null);
                        finishTyping();
                        setMode({ kind: "frame" });
                      }}
                    >
                      <Group size={14} />
                    </button>

                    <div className="mm-follow-menu-wrap">
                      <button
                        type="button"
                        className={`mm-follow-btn${followSubmenu === "more" ? " active" : ""}`}
                        title="更多节点操作"
                        aria-label="更多节点操作"
                        onClick={() => setFollowSubmenu((m) => (m === "more" ? null : "more"))}
                      >
                        <Ellipsis size={14} />
                      </button>
                      {followSubmenu === "more" && primaryNode && (
                        <div className="mm-menu-pop mm-follow-pop is-align-end">
                          <button
                            type="button"
                            className="mm-menu-item"
                            onClick={() => {
                              setFollowSubmenu(null);
                              startRename(primaryNode.id);
                            }}
                          >
                            <Pencil size={13} />
                            <span>编辑文字</span>
                          </button>
                          <button
                            type="button"
                            className="mm-menu-item"
                            onClick={() => {
                              setFollowSubmenu(null);
                              finishTyping();
                              noteChangedRef.current = false;
                              setNoteId(primaryNode.id);
                            }}
                          >
                            <MessageSquareText size={13} />
                            <span>{primaryNode.note ? "编辑批注" : "添加批注"}</span>
                          </button>
                          {primaryNode.url && (
                            <button
                              type="button"
                              className="mm-menu-item"
                              onClick={() => {
                                setFollowSubmenu(null);
                                commitDoc(updateNode(doc, primaryNode.id, (n) => ({ ...n, url: undefined })));
                              }}
                            >
                              <Unlink size={13} />
                              <span>移除网页链接</span>
                            </button>
                          )}
                          {primaryNode.image && (
                            <button
                              type="button"
                              className="mm-menu-item"
                              onClick={() => {
                                setFollowSubmenu(null);
                                commitDoc(
                                  updateNode(doc, primaryNode.id, (n) => ({
                                    ...n,
                                    image: undefined,
                                    imageName: undefined,
                                  }))
                                );
                              }}
                            >
                              <ImageOff size={13} />
                              <span>移除节点图片</span>
                            </button>
                          )}
                          {primaryNode.parentId && (
                            <>
                              <div className="mm-menu-sep" />
                              <button
                                type="button"
                                className="mm-menu-item is-danger"
                                onClick={() => {
                                  setFollowSubmenu(null);
                                  removeSelectedNodes();
                                }}
                              >
                                <Trash2 size={13} />
                                <span>删除节点</span>
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </FollowToolbarOverlay>
            )}

            {/* Anchored Inline AI Rewrite Popover beside selected MindMap node(s) */}
            {editing && inlineRewriteIds && inlineRewriteIds.length > 0 && (
              <NodeAnchoredOverlay
                geometry={geometry}
                ids={inlineRewriteIds}
                canvasRef={canvasRef}
                estimatedWidth={384}
                estimatedHeight={44}
                className="mm-rewrite-anchor"
              >
                <InlineAiRewritePopover
                  label="AI 改写所选节点"
                  source={`${fileName} · 思维导图`}
                  scope={`改写范围 · ${inlineRewriteIds.length} 个节点`}
                  excerpt={inlineRewriteIds
                    .map((id) => doc.nodes[id]?.label)
                    .filter(Boolean)
                    .join("、")}
                  onSubmit={(instruction) => submitInlineNodeRewrite(inlineRewriteIds, instruction)}
                  onDismiss={() => setInlineRewriteIds(null)}
                />
              </NodeAnchoredOverlay>
            )}

            {/* In-Place Node AI Modification Status Capsule */}
            {!inlineRewriteIds && localAiAnchorIds && localAiAnchorIds.length > 0 && effectiveAiStatus && (
              <NodeAnchoredOverlay
                geometry={geometry}
                ids={localAiAnchorIds}
                canvasRef={canvasRef}
                estimatedWidth={168}
                estimatedHeight={32}
                className="mm-ai-status-anchor"
              >
                <DocumentAiStatusCapsule
                  status={effectiveAiStatus}
                  local
                  onBrowseChanges={() => {
                    setAiReviewExpanded(true);
                    setLocalAiAnchorIds(null);
                    window.requestAnimationFrame(() => {
                      aiReviewPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                    });
                  }}
                  onOpenReply={onOpenInlineAiReply}
                />
              </NodeAnchoredOverlay>
            )}
          </ReactFlow>
        </div>
      </CanvasApiContext.Provider>

      {/* Bottom Status Bar aligned with evercalc-next */}
      <footer className="mm-statusbar editor-map-status">
        <div className="mm-status-left">
          <GitFork size={12} />
          <span>{currentLayoutName}</span>
          <span>·</span>
          <span>{nodeCount} 个节点</span>
          {doc.links.length > 0 && (
            <>
              <span>·</span>
              <span>{doc.links.length} 条跨连线</span>
            </>
          )}
          {doc.frames.length > 0 && (
            <>
              <span>·</span>
              <span>{doc.frames.length} 个外框</span>
            </>
          )}
          {imageNodeCount > 0 && (
            <>
              <span>·</span>
              <span>{imageNodeCount} 张图片</span>
            </>
          )}
          {attachedRefCount > 0 && (
            <>
              <span>·</span>
              <span>{attachedRefCount} 份参考</span>
            </>
          )}
          {notice && <span className="mm-status-notice">{notice}</span>}
        </div>
      </footer>

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(e) => handleImportImage(e.target.files?.[0])}
      />

      {/* Unified Project & External Attachment Picker */}
      {dialog?.kind === "filePath" && (() => {
        const targetNode = doc.nodes[dialog.nodeId];
        const normRoot = projectRoot?.replace(/\/+$/, "") ?? "";
        const mountedItems: PickedAttachmentItem[] = targetNode
          ? getNodeFileRefs(targetNode).map((ref) => ({
              kind: ref.kind === "loom_note" ? "loom_note" : "file",
              label: ref.label,
              target: ref.target,
              isExternal:
                ref.kind === "file" &&
                ref.target.startsWith("/") &&
                (!normRoot || !ref.target.startsWith(`${normRoot}/`)),
            }))
          : [];
        return (
          <WorkspaceAttachmentPicker
            open
            mode="manage"
            title="挂载参考资料 / 附件"
            subtitle="项目内可按分类挑选或搜索；项目外点击右侧直接弹出系统文件浏览器"
            projectRoot={projectRoot}
            excludeFilePath={filePath}
            mountedItems={mountedItems}
            onClose={() => setDialog(null)}
            onToggleItem={(item) =>
              toggleNodeFileRef(dialog.nodeId, {
                kind: item.kind,
                label: item.label,
                target: item.target,
              })
            }
            onPickItems={(items) => addPickedRefsToNode(dialog.nodeId, items)}
          />
        );
      })()}

      {/* Lightweight Monochrome Modals */}
      {dialog && dialog.kind !== "filePath" && (
        <div className="mm-modal-backdrop" onMouseDown={() => setDialog(null)}>
          <div className="mm-modal-box" onMouseDown={(e) => e.stopPropagation()}>
            <div className="mm-modal-head">
              <strong>
                {dialog.kind === "url"
                  ? "插入网页链接"
                  : dialog.kind === "fileView"
                    ? "节点参考资料"
                    : dialog.kind === "keys"
                      ? "思维导图快捷操作"
                      : dialog.kind === "aiRewrite"
                        ? "AI 改写所选节点"
                        : "从导图开始分析"}
              </strong>
              <button type="button" className="icon-btn-sm" onClick={() => setDialog(null)}>
                <X size={13} />
              </button>
            </div>

            <div className="mm-modal-body">
              {dialog.kind === "url" && (
                <>
                  <input
                    className="text-input mm-modal-input-full"
                    placeholder="https://..."
                    value={dialogValue}
                    autoFocus
                    onChange={(e) => setDialogValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) submitUrlOrFileDialog();
                    }}
                  />
                  {dialogError && <div className="mm-modal-error">{dialogError}</div>}
                </>
              )}

              {dialog.kind === "fileView" && (
                <>
                  <div className="mm-ref-view-title">{dialog.nodeName}</div>
                  <div className="mm-ref-view-list">
                    {dialog.refs.map((ref) => {
                      const kindBadge = ref.kind === "loom_note" ? "脉络" : formatAttachmentKindLabel(ref.target || ref.label);
                      return (
                        <div key={`${ref.kind}:${ref.target}`} className="mm-ref-view-item">
                          <AttachmentKindIcon nameOrPath={ref.target || ref.label} size={15} />
                          <div className="mm-ref-view-meta">
                            <div className="mm-ref-view-name-row">
                              <strong>{ref.label}</strong>
                              <span className="vl-att-kind-tag">{kindBadge}</span>
                            </div>
                            <code>{ref.target}</code>
                          </div>
                          <button
                            type="button"
                            className="btn-ghost mm-tool-btn"
                            onClick={() => openSingleRef(ref)}
                          >
                            {ref.kind === "file" && onOpenLocalFile ? "打开" : "复制"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {dialog.kind === "keys" && (
                <dl className="mm-key-grid">
                  {[
                    ["双击节点", "编辑节点文字"],
                    ["Tab / Enter", "新增子主题 / 同级主题"],
                    ["F2 / Delete", "编辑 / 删除所选节点"],
                    ["Shift + 单击 / 空白拖动", "多选或框选节点"],
                    ["单击 / 双击边线或外框", "选中 / 编辑连线或外框文字"],
                    ["选中边线或外框按 Delete", "移除跨节点连线或外框"],
                    ["Cmd / Ctrl + Z / Shift+Z", "撤销 / 重做"],
                    ["Cmd / Ctrl + S", "保存到本地文件"],
                    ["右键拖动 / 滚轮", "平移画布 / 缩放"],
                  ].map(([k, v]) => (
                    <React.Fragment key={k}>
                      <dt>{v}</dt>
                      <dd>{k}</dd>
                    </React.Fragment>
                  ))}
                </dl>
              )}

              {dialog.kind === "analysis" && (
                <>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className={analysisScope === "map" ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"}
                      onClick={() => setAnalysisScope("map")}
                    >
                      整张导图
                    </button>
                    <button
                      type="button"
                      disabled={selected.length === 0}
                      className={analysisScope === "branch" ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"}
                      onClick={() => setAnalysisScope("branch")}
                    >
                      所选分支 ({selected.length})
                    </button>
                  </div>
                  <textarea
                    className="mm-note-textarea"
                    rows={4}
                    value={dialogValue}
                    autoFocus
                    onChange={(e) => setDialogValue(e.target.value)}
                  />
                </>
              )}

              {dialog.kind === "aiRewrite" && (
                <>
                  <div style={{ fontSize: 12, color: "var(--vl-muted)" }}>
                    所选节点（{dialog.nodeIds.length} 个）：{dialog.excerpt.slice(0, 120)}
                  </div>
                  <textarea
                    className="mm-note-textarea"
                    rows={3}
                    placeholder="告诉 AI 如何扩展、细化或重构这些节点…"
                    value={dialogValue}
                    autoFocus
                    onChange={(e) => setDialogValue(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submitAiPromptDialog();
                    }}
                  />
                </>
              )}
            </div>

            <div className="mm-modal-foot">
              {dialog.kind === "url" && (
                <>
                  <button type="button" className="btn-ghost" onClick={() => setDialog(null)}>
                    取消
                  </button>
                  <button type="button" className="btn-primary" onClick={submitUrlOrFileDialog}>
                    应用
                  </button>
                </>
              )}
              {dialog.kind === "fileView" && (
                <>
                  {editing && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        setSelected([dialog.nodeId]);
                        setDialogError("");
                        setDialogValue("");
                        setDialog({ kind: "filePath", nodeId: dialog.nodeId });
                      }}
                    >
                      管理资料
                    </button>
                  )}
                  <button type="button" className="btn-primary" onClick={() => setDialog(null)}>
                    完成
                  </button>
                </>
              )}
              {dialog.kind === "keys" && (
                <button type="button" className="btn-primary" onClick={() => setDialog(null)}>
                  完成
                </button>
              )}
              {(dialog.kind === "analysis" || dialog.kind === "aiRewrite") && (
                <>
                  <button type="button" className="btn-ghost" onClick={() => setDialog(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!dialogValue.trim()}
                    onClick={submitAiPromptDialog}
                  >
                    发送给 AI
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function MindMapCanvas(props: Props) {
  return (
    <ReactFlowProvider key={props.filePath}>
      <MindMapInner {...props} />
    </ReactFlowProvider>
  );
}
