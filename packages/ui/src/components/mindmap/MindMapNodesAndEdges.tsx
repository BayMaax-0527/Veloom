import type React from "react";
import { useContext, useEffect, useMemo, useRef } from "react";
import {
  BaseEdge,
  Handle,
  Position,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { FileText, Link2, MessageSquareText, Minus, X } from "lucide-react";
import {
  MINDMAP_MAX_NOTE_LENGTH,
  MINDMAP_MAX_TEXT_LENGTH,
  type MindMapNode,
} from "../../../../shared/src/Mindmap.js";
import { branchColor, pathMidpoint } from "./Layout.js";
import { CanvasApiContext, getNodeFileRefs, type TopicNodeData, type WireEdgeData } from "./MindMapTypes.js";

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

export function TopicNode({ data }: NodeProps<Node<TopicNodeData>>) {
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
            onBlur={() => api.finishTyping()}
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

        {!isEditing &&
          (() => {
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
            <button
              type="button"
              className="icon-btn-sm"
              title="关闭批注"
              aria-label="关闭批注"
              onClick={api.closeNote}
            >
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
              if (
                api.editing &&
                (e.metaKey || e.ctrlKey) &&
                e.key.toLowerCase() === "s" &&
                !e.nativeEvent.isComposing
              ) {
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
            <span>
              {(n.note ?? "").length} / {MINDMAP_MAX_NOTE_LENGTH}
            </span>
            <button type="button" className="btn-primary mm-tool-btn" onClick={api.closeNote}>
              完成
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function WireEdge({ id, data }: EdgeProps<Edge<WireEdgeData>>) {
  const api = useContext(CanvasApiContext);
  const midpoint = useMemo(() => (data?.label ? pathMidpoint(data.path) : null), [data?.path, data?.label]);
  if (!data) return null;
  const selected = api?.relation?.id === data.relationId;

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

export const NODE_TYPES = { topic: TopicNode };
export const EDGE_TYPES = { wire: WireEdge };
