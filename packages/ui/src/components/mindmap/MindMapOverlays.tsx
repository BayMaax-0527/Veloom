import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Panel, ViewportPortal, useReactFlow, useViewport } from "@xyflow/react";
import { Map as MapIcon, Minus, Plus, Scan, Sparkles, X } from "lucide-react";
import type { MindMapDocument, MindMapEdgeStyle } from "@veloom/shared/Mindmap.js";
import { useT } from "../../app/UseLocale.js";
import { FloatingSelectionBar } from "../FloatingSelectionBar.js";
import { branchStyle, crossPath, frameBounds, type MindMapBox, type MindMapGeometry } from "./Layout.js";
import type { CanvasApi } from "./MindMapTypes.js";

export function LinkPreviewOverlay({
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

export function FramesAndTimelineOverlay({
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
            <path d={`M${root.x + root.w / 2},0 H${decorations[decorations.length - 1].x + 24}`} />
            {decorations.map((dec) => {
              const decStyle = branchStyle(doc, dec.branch);
              return (
                <circle
                  key={dec.id}
                  cx={dec.x}
                  cy={0}
                  r={4}
                  fill={decStyle.bg}
                  stroke={decStyle.ink}
                  strokeWidth={2}
                />
              );
            })}
          </g>
        )}
      </svg>
    </ViewportPortal>
  );
}

export function CaptionFloatingInput({ api }: { api: CanvasApi }) {
  const { t } = useT();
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
      ? (doc.frames.find((f) => f.id === relation.id)?.name ?? "")
      : relation.kind === "link"
        ? (doc.links.find((l) => l.id === relation.id)?.label ?? "")
        : (doc.nodes[relation.id]?.branchLabel ?? "");

  return (
    <input
      ref={inputRef}
      className="mm-caption-input nodrag nopan"
      maxLength={60}
      placeholder={
        relation.kind === "frame" ? t("ms.mm.frameTitlePlaceholder") : t("ms.mm.edgeLabelPlaceholder")
      }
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

export function FollowToolbarOverlay({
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
  const [size, setSize] = useState({ w: 0, h: 0 });
  const bounds = frameBounds(ids, geometry.boxes);
  const hasBounds = Boolean(bounds);

  useLayoutEffect(() => {
    const pane = canvasRef.current;
    const bar = ref.current;
    if (!hasBounds || !pane || !bar) return;
    const update = () => {
      setCanvasDim({ width: pane.clientWidth, height: pane.clientHeight });
      setSize({ w: bar.offsetWidth, h: bar.offsetHeight });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(pane);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [canvasRef, hasBounds]);

  const { width, height } = canvasDim;
  if (!bounds) return null;
  const left = bounds.x * zoom + x;
  const right = (bounds.x + bounds.w) * zoom + x;
  const top = bounds.y * zoom + y;
  const bottom = (bounds.y + bounds.h) * zoom + y;
  const outside = !size.w || right < 0 || left > width || bottom < 0 || top > height;
  const clamp = (v: number, limit: number) => Math.max(8, Math.min(limit - 8, v));
  const above = top - size.h - 8;
  const below = bottom + 8;
  const preferAbove = above >= 8 || (below + size.h > height - 8 && top > height - bottom);
  const chosen = {
    x: clamp((left + right - size.w) / 2, width - size.w),
    y: clamp(preferAbove ? above : below, height - size.h),
  };
  return (
    <div
      ref={ref}
      className="mm-follow-bar nodrag nopan"
      data-menu-above={chosen.y > height - chosen.y - size.h || undefined}
      data-clear-bottom-right={
        (!outside && ids.length === 1 && bottom > height - 56 && right > width - 184) || undefined
      }
      data-clear-bottom-left={
        (!outside && ids.length === 1 && bottom > height - 96 && left < 136) || undefined
      }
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

export function NodeAnchoredOverlay({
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

export function MindMapSelectionFloatBar({
  doc,
  geometry,
  ids,
  canvasRef,
  onSendToAi,
  onClear,
}: {
  doc: MindMapDocument;
  geometry: MindMapGeometry;
  ids: string[];
  canvasRef: React.RefObject<HTMLDivElement | null>;
  onSendToAi: () => void;
  onClear: () => void;
}) {
  const { t } = useT();
  const { x, y, zoom } = useViewport();
  const bounds = frameBounds(ids, geometry.boxes);
  if (!bounds || ids.length === 0) return null;

  const singleLabel = ids.length === 1 ? doc.nodes[ids[0]]?.label?.trim() || "" : "";
  const label = singleLabel || t("ms.mm.scopeSelectedNodes", { count: ids.length });

  return (
    <FloatingSelectionBar
      boundaryRef={canvasRef}
      repositionKey={`${ids.join(",")}:${Math.round(x)}:${Math.round(y)}:${zoom.toFixed(3)}`}
      ariaLabel={t("ms.mm.selectionToolbarAria")}
      getAnchor={() => {
        const pane = canvasRef.current;
        if (!pane) return null;
        const paneRect = pane.getBoundingClientRect();
        if (paneRect.width === 0 && paneRect.height === 0) return null;
        return {
          left: paneRect.left + bounds.x * zoom + x,
          right: paneRect.left + (bounds.x + bounds.w) * zoom + x,
          top: paneRect.top + bounds.y * zoom + y,
          bottom: paneRect.top + (bounds.y + bounds.h) * zoom + y,
        };
      }}
    >
      <span className="vl-doc-selection-float-label" title={label}>
        {label}
      </span>
      <span className="vl-doc-selection-float-sep" aria-hidden="true" />
      <div className="vl-doc-selection-float-actions">
        <button type="button" className="btn-primary mm-tool-btn" onClick={onSendToAi}>
          <Sparkles size={12} />
          <span>{t("ms.mm.sendToAi")}</span>
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          onClick={onClear}
          title={t("sf.common.clearAnchor")}
          aria-label={t("sf.common.clearAnchor")}
        >
          <X size={13} />
        </button>
      </div>
    </FloatingSelectionBar>
  );
}

export function ZoomPanel({
  showMiniMap,
  onToggleMiniMap,
}: {
  showMiniMap: boolean;
  onToggleMiniMap: () => void;
}) {
  const { t } = useT();
  const flow = useReactFlow();
  const { zoom } = useViewport();
  return (
    <Panel position="bottom-right" className="mm-zoom-panel">
      <button
        type="button"
        className="vl-capsule-view-btn"
        title={t("ms.mm.zoomOut")}
        aria-label={t("ms.mm.zoomOut")}
        onClick={() => void flow.zoomOut({ duration: 120 })}
      >
        <Minus size={13} />
      </button>
      <button
        type="button"
        className="mm-zoom-pct"
        title={t("ms.mm.zoomReset")}
        onClick={() => void flow.zoomTo(1, { duration: 120 })}
      >
        {Math.round(zoom * 100)}%
      </button>
      <button
        type="button"
        className="vl-capsule-view-btn"
        title={t("ms.mm.zoomIn")}
        aria-label={t("ms.mm.zoomIn")}
        onClick={() => void flow.zoomIn({ duration: 120 })}
      >
        <Plus size={13} />
      </button>
      <button
        type="button"
        className="vl-capsule-view-btn"
        title={t("ms.mm.fitCanvas")}
        aria-label={t("ms.mm.fitCanvas")}
        onClick={() =>
          void flow.fitView({
            padding: 0.2,
            minZoom: 0.2,
            maxZoom: 1.15,
            duration: 180,
            interpolate: "linear",
          })
        }
      >
        <Scan size={13} />
      </button>
      <button
        type="button"
        className={`vl-capsule-view-btn ${showMiniMap ? "active" : ""}`}
        title={showMiniMap ? t("ms.mm.hideMiniMap") : t("ms.mm.showMiniMap")}
        aria-label={showMiniMap ? t("ms.mm.hideMiniMap") : t("ms.mm.showMiniMap")}
        onClick={onToggleMiniMap}
      >
        <MapIcon size={13} />
      </button>
    </Panel>
  );
}
