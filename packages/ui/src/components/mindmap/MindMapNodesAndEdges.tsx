import {
  MINDMAP_MAX_NOTE_LENGTH,
  MINDMAP_MAX_TEXT_LENGTH,
  type MindMapNode,
} from "@veloom/shared/Mindmap.js";
import {
  BaseEdge,
  type Edge,
  type EdgeProps,
  Handle,
  type Node,
  type NodeProps,
  Position,
} from "@xyflow/react";
import { FileText, Link2, MessageSquareText, Minus, X } from "lucide-react";
import type React from "react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../app/UseLocale.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import {
  getRemoteImageDisplayHost,
  isRemoteDocumentImage,
  isSafeDocumentImage,
  isSafeRemoteHttpsImage,
} from "../markdown/RichFormattingPure.js";
import { branchStyle, labelBacking, pathMidpoint } from "./Layout.js";
import { CanvasApiContext, getNodeFileRefs, type TopicNodeData, type WireEdgeData } from "./MindMapTypes.js";

function MarkedLabel({ node, root }: { node: MindMapNode; root: boolean }) {
  const spans: Array<{ text: string; color?: string; highlight?: string }> = [];
  for (let i = 0; i < node.label.length; i += 1) {
    const mark = node.marks?.[i] ?? null;
    const color = mark?.color;
    const highlight = labelBacking(root, color, mark?.highlight);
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
  const { t } = useT();
  const api = useContext(CanvasApiContext);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { box } = data;
  const n = box.node;
  const isSelected = Boolean(api?.selected.includes(n.id));
  const isEditing = api?.typing?.id === n.id;
  const isNoteOpen = api?.noteId === n.id;
  const pending = api?.remoteImages.get(n.id);
  const [loadedRemoteImage, setLoadedRemoteImage] = useState<{ raw: string; dataUrl: string } | null>(() =>
    pending && pending.raw === n.image && pending.dataUrl
      ? { raw: pending.raw, dataUrl: pending.dataUrl }
      : null
  );
  const [loadingRemoteImage, setLoadingRemoteImage] = useState(() =>
    Boolean(pending && pending.raw === n.image && !pending.dataUrl)
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  useEffect(() => {
    if (!pending || pending.raw !== n.image) {
      setLoadingRemoteImage(false);
      return;
    }
    if (pending.dataUrl) {
      setLoadedRemoteImage({ raw: pending.raw, dataUrl: pending.dataUrl });
      setLoadingRemoteImage(false);
      return;
    }
    let current = true;
    setLoadingRemoteImage(true);
    void pending.result.then((dataUrl) => {
      if (!current) return;
      setLoadingRemoteImage(false);
      if (dataUrl) setLoadedRemoteImage({ raw: pending.raw, dataUrl });
    });
    return () => {
      current = false;
    };
  }, [pending, n.image]);

  if (!api) return null;

  const foldDir = box.direction === "catalog" ? "down" : box.direction;
  const bStyle = branchStyle(api.doc, box.branch);
  const directImageSrc = n.image ? api.resolveImageSrc(n.image) : "";
  const remoteImageUrl = n.image && !directImageSrc ? isRemoteDocumentImage(n.image) : null;
  const safeHttpsRemoteImage = remoteImageUrl ? isSafeRemoteHttpsImage(remoteImageUrl) : null;
  const cachedSyncSrc = pending && pending.raw === n.image && pending.dataUrl ? pending.dataUrl : "";
  const effectiveImageSrc =
    directImageSrc ||
    cachedSyncSrc ||
    (loadedRemoteImage && loadedRemoteImage.raw === n.image ? loadedRemoteImage.dataUrl : "");

  async function handleLoadRemoteMindMapImage() {
    if (!n.image || !safeHttpsRemoteImage || loadingRemoteImage) return;
    const fetchFn = tryGetVeloomClient()?.files?.fetchRemoteImageDataUrl;
    if (typeof fetchFn !== "function") return;
    const raw = n.image;
    const cache = api!.remoteImages;
    const existing = cache.get(n.id);
    if (existing && existing.raw === raw) {
      if (existing.dataUrl) {
        setLoadedRemoteImage({ raw, dataUrl: existing.dataUrl });
        return;
      }
      return;
    }
    const entry: { raw: string; result: Promise<string>; dataUrl?: string } = {
      raw,
      result: Promise.resolve(""),
    };
    const result = fetchFn(safeHttpsRemoteImage)
      .then((res) => (res?.dataUrl ? isSafeDocumentImage(res.dataUrl) || "" : ""))
      .catch(() => "")
      .then((dataUrl) => {
        if (dataUrl) {
          entry.dataUrl = dataUrl;
        } else if (cache.get(n.id) === entry) {
          cache.delete(n.id);
        }
        return dataUrl;
      });
    entry.result = result;
    cache.set(n.id, entry);
    setLoadingRemoteImage(true);
    const dataUrl = await result;
    if (!mountedRef.current || cache.get(n.id) !== entry) return;
    if (dataUrl) setLoadedRemoteImage({ raw, dataUrl });
    setLoadingRemoteImage(false);
  }

  return (
    <div
      className={`mm-topic depth-${Math.min(2, box.depth)} ${isSelected ? "selected" : ""}`}
      style={
        {
          width: box.w,
          height: box.h,
          "--mm-branch-ink": bStyle.ink,
          "--mm-branch-bg": bStyle.bg,
          "--mm-branch-border": bStyle.border,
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

      {effectiveImageSrc ? (
        <img
          className="mm-topic-image"
          src={effectiveImageSrc}
          alt={n.imageName || t("ms.mm.nodeImageAlt")}
          draggable={false}
        />
      ) : remoteImageUrl ? (
        <div
          className="mm-topic-image nodrag nopan"
          data-remote-image-blocked="true"
          data-remote-image-host={getRemoteImageDisplayHost(remoteImageUrl)}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "var(--vl-space-1)",
            padding: "var(--vl-space-1) var(--vl-space-2)",
            fontSize: "var(--vl-text-2xs)",
            color: "var(--vl-muted)",
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <span>
            {safeHttpsRemoteImage
              ? t("chat.remoteImage.blockedTitle", { host: getRemoteImageDisplayHost(remoteImageUrl) })
              : t("chat.remoteImage.blockedPlaintext", { host: getRemoteImageDisplayHost(remoteImageUrl) })}
          </span>
          {safeHttpsRemoteImage &&
            typeof tryGetVeloomClient()?.files?.fetchRemoteImageDataUrl === "function" && (
              <button
                type="button"
                className="mm-topic-badge nodrag nopan"
                disabled={loadingRemoteImage}
                onClick={() => void handleLoadRemoteMindMapImage()}
              >
                {loadingRemoteImage ? t("chat.remoteImage.loading") : t("chat.remoteImage.loadOnce")}
              </button>
            )}
        </div>
      ) : null}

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
            <MarkedLabel node={n} root={box.depth === 0} />
          </span>
        )}

        {!isEditing &&
          (() => {
            const fileRefs = getNodeFileRefs(n);
            if (fileRefs.length === 0) return null;
            const tip =
              fileRefs.length === 1
                ? t("ms.mm.openRefTooltip", { target: fileRefs[0].target })
                : t("ms.mm.mountedRefsTooltip", {
                    count: fileRefs.length,
                    labels: fileRefs.map((r) => r.label).join(t("ms.common.listSep")),
                  });
            return (
              <button
                type="button"
                className={`mm-topic-badge nodrag nopan${fileRefs.length > 1 ? " has-count" : ""}`}
                title={tip}
                aria-label={tip}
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
            title={t("ms.mm.openUrlTooltip", { url: n.url })}
            aria-label={t("ms.mm.openUrlTooltip", { url: n.url })}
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
          title={n.collapsed ? t("ms.mm.expandChildren", { count: box.count }) : t("ms.mm.collapseChildren")}
          aria-label={
            n.collapsed ? t("ms.mm.expandChildren", { count: box.count }) : t("ms.mm.collapseChildren")
          }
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
          title={api.editing ? (n.note ? t("ms.mm.editNote") : t("ms.mm.addNote")) : t("ms.mm.viewNote")}
          aria-label={api.editing ? (n.note ? t("ms.mm.editNote") : t("ms.mm.addNote")) : t("ms.mm.viewNote")}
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
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              api.closeNote();
            }
          }}
        >
          <div className="mm-note-pop-head">
            <span>{t("ms.mm.nodeNoteTitle")}</span>
            <button
              type="button"
              className="icon-btn-sm"
              title={t("ms.mm.closeNote")}
              aria-label={t("ms.mm.closeNote")}
              onClick={api.closeNote}
            >
              <X size={12} />
            </button>
          </div>
          <textarea
            className="mm-note-textarea"
            rows={4}
            maxLength={MINDMAP_MAX_NOTE_LENGTH}
            placeholder={t("ms.mm.nodeNotePlaceholder")}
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
              {t("ms.common.done")}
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
        stroke: selected ? "var(--vl-accent)" : data.color,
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
