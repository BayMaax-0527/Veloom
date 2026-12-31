import { Check, X } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import styles from "./ImageAnnotate.module.css";
import { applyRedactionsToImageData } from "./ImageAnnotateRaster.js";
import {
  type BrushColorId,
  clamp01,
  getBrushPreset,
  type ImageAnnotateOp,
  type ImageAnnotateTool,
  type NormalizedRect,
  nextStepPinIndex,
  normalizeRect,
  type RedactStyle,
} from "./ImageAnnotateTypes.js";

export const ANNOTATE_MIN_ZOOM = 0.25;
export const ANNOTATE_MAX_ZOOM = 4;

export function clampAnnotateZoom(value: number): number {
  return Math.max(ANNOTATE_MIN_ZOOM, Math.min(ANNOTATE_MAX_ZOOM, Number(value.toFixed(2))));
}

const INTERACTIVE_SPACE_TARGET_SELECTOR =
  "button,input,textarea,select,[contenteditable='true'],[role='button']";

export function estimateAnnotateTextWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    units += cp > 0x7f ? 1.05 : 0.62;
  }
  return Math.max(fontSize * 2, Math.ceil(units * fontSize));
}

export interface ImageAnnotateCanvasProps {
  src: string;
  alt: string;
  tool: ImageAnnotateTool;
  colorId: BrushColorId;
  redactStyle: RedactStyle;
  ops: ReadonlyArray<ImageAnnotateOp>;
  crop: NormalizedRect | null;
  zoom: number;
  fitMode: boolean;
  pan: { x: number; y: number };
  onZoomChange: (nextZoom: number, exitFit?: boolean) => void;
  onFitScaleChange: (fitScale: number) => void;
  onPanChange: (nextPan: { x: number; y: number }) => void;
  onAddOp: (op: ImageAnnotateOp) => void;
  onCropChange: (nextCrop: NormalizedRect | null) => void;
  onTextEditingChange: (editing: boolean) => void;
  cancelTextRef?: React.MutableRefObject<(() => void) | null>;
}

type ActiveGesture =
  | { kind: "pan"; startClientX: number; startClientY: number; originX: number; originY: number }
  | { kind: "rect"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "arrow"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "redact"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "crop"; x1: number; y1: number; x2: number; y2: number };

interface PendingTextNote {
  x: number;
  y: number;
  value: string;
}

function buildArrowHeadPoints(x1: number, y1: number, x2: number, y2: number, headLen: number): string {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const spread = Math.PI / 6;
  const p1x = x2 - headLen * Math.cos(angle - spread);
  const p1y = y2 - headLen * Math.sin(angle - spread);
  const p2x = x2 - headLen * Math.cos(angle + spread);
  const p2y = y2 - headLen * Math.sin(angle + spread);
  return `${x2},${y2} ${p1x},${p1y} ${p2x},${p2y}`;
}

export function ImageAnnotateCanvas({
  src,
  alt,
  tool,
  colorId,
  redactStyle,
  ops,
  crop,
  zoom,
  fitMode,
  pan,
  onZoomChange,
  onFitScaleChange,
  onPanChange,
  onAddOp,
  onCropChange,
  onTextEditingChange,
  cancelTextRef,
}: ImageAnnotateCanvasProps) {
  const { t: tr } = useT();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const redactCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({ w: 800, h: 600 });
  const [imgLoadedState, setImgLoadedState] = useState<{ src: string; version: number }>({
    src: "",
    version: 0,
  });
  const [canvasRendered, setCanvasRendered] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [gesture, setGesture] = useState<ActiveGesture | null>(null);
  const [pendingText, setPendingText] = useState<PendingTextNote | null>(null);
  const pendingTextRef = useRef<PendingTextNote | null>(null);
  pendingTextRef.current = pendingText;

  const redactOps = useMemo(
    () => ops.filter((op): op is Extract<ImageAnnotateOp, { kind: "redact" }> => op.kind === "redact"),
    [ops]
  );
  const isDraggingRedact = gesture?.kind === "redact";
  const activeRedactRect =
    gesture?.kind === "redact" ? normalizeRect(gesture.x1, gesture.y1, gesture.x2, gesture.y2) : null;
  const dragRedactX = activeRedactRect?.x ?? -1;
  const dragRedactY = activeRedactRect?.y ?? -1;
  const dragRedactW = activeRedactRect?.w ?? 0;
  const dragRedactH = activeRedactRect?.h ?? 0;
  const hasRedactLayer = redactOps.length > 0 || isDraggingRedact;

  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize((prev) =>
        prev.w === img.naturalWidth && prev.h === img.naturalHeight
          ? prev
          : { w: img.naturalWidth, h: img.naturalHeight }
      );
      setImgLoadedState((prev) => (prev.src === src ? prev : { src, version: prev.version + 1 }));
    }
  }, [src]);

  useEffect(() => {
    const canvas = redactCanvasRef.current;
    const img = imgRef.current;
    if (!hasRedactLayer || !canvas) {
      setCanvasRendered(false);
      return;
    }

    const activeRedactions: Array<{ style: RedactStyle; rect: NormalizedRect }> = redactOps.map((op) => ({
      style: op.style,
      rect: op.rect,
    }));
    if (isDraggingRedact && dragRedactW > 0.001 && dragRedactH > 0.001) {
      activeRedactions.push({
        style: redactStyle,
        rect: { x: dragRedactX, y: dragRedactY, w: dragRedactW, h: dragRedactH },
      });
    }

    const imgReady = Boolean(
      img &&
        img.naturalWidth > 0 &&
        img.naturalHeight > 0 &&
        (img.complete || (imgLoadedState.src === src && imgLoadedState.version > 0))
    );
    if (!imgReady || !img) {
      setCanvasRendered(false);
      return;
    }

    const imgW = img.naturalWidth;
    const imgH = img.naturalHeight;
    let ctx: CanvasRenderingContext2D | null = null;

    try {
      ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx || typeof ctx.getImageData !== "function" || typeof ctx.putImageData !== "function") {
        setCanvasRendered(false);
        return;
      }

      if (canvas.width !== imgW) canvas.width = imgW;
      if (canvas.height !== imgH) canvas.height = imgH;
      ctx.clearRect?.(0, 0, imgW, imgH);

      if (activeRedactions.length === 0) {
        setCanvasRendered(false);
        return;
      }

      let renderedAny = false;
      for (const item of activeRedactions) {
        const rx0 = Math.max(0, Math.min(imgW, Math.floor(item.rect.x * imgW)));
        const ry0 = Math.max(0, Math.min(imgH, Math.floor(item.rect.y * imgH)));
        const rx1 = Math.max(0, Math.min(imgW, Math.ceil((item.rect.x + item.rect.w) * imgW)));
        const ry1 = Math.max(0, Math.min(imgH, Math.ceil((item.rect.y + item.rect.h) * imgH)));
        const rw = rx1 - rx0;
        const rh = ry1 - ry0;
        if (rw <= 0 || rh <= 0) continue;

        ctx.save?.();
        ctx.globalCompositeOperation = "destination-over";
        ctx.drawImage(img, rx0, ry0, rw, rh, rx0, ry0, rw, rh);
        ctx.restore?.();

        const imgData = ctx.getImageData(rx0, ry0, rw, rh);
        if (!imgData?.data) {
          ctx.clearRect?.(0, 0, imgW, imgH);
          setCanvasRendered(false);
          return;
        }
        applyRedactionsToImageData(imgData, [item], imgW, imgH, { x: rx0, y: ry0, w: rw, h: rh });
        ctx.putImageData(imgData, rx0, ry0);
        renderedAny = true;
      }

      setCanvasRendered(renderedAny);
    } catch {
      try {
        ctx?.clearRect?.(0, 0, imgW, imgH);
      } catch {
        // Ignore clear failure on tainted or unsupported canvas context.
      }
      setCanvasRendered(false);
    }
  }, [
    src,
    imgLoadedState.src,
    imgLoadedState.version,
    hasRedactLayer,
    redactOps,
    isDraggingRedact,
    dragRedactX,
    dragRedactY,
    dragRedactW,
    dragRedactH,
    redactStyle,
  ]);

  useEffect(() => {
    onTextEditingChange(Boolean(pendingText));
  }, [pendingText, onTextEditingChange]);

  useEffect(() => {
    if (!cancelTextRef) return;
    cancelTextRef.current = () => {
      pendingTextRef.current = null;
      setPendingText(null);
    };
    return () => {
      cancelTextRef.current = null;
    };
  }, [cancelTextRef]);

  useEffect(() => {
    if (pendingText) {
      requestAnimationFrame(() => textInputRef.current?.focus());
    }
  }, [pendingText]);

  const recomputeFit = useCallback(() => {
    const stage = stageRef.current;
    if (!stage || stage.clientWidth <= 0 || stage.clientHeight <= 0) return;
    const availW = Math.max(120, stage.clientWidth - 48);
    const availH = Math.max(120, stage.clientHeight - 48);
    const scale = clampAnnotateZoom(Math.min(1, availW / naturalSize.w, availH / naturalSize.h));
    onFitScaleChange(scale);
  }, [naturalSize.h, naturalSize.w, onFitScaleChange]);

  useEffect(() => {
    recomputeFit();
  }, [recomputeFit]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => recomputeFit());
    observer.observe(stage);
    return () => observer.disconnect();
  }, [recomputeFit]);

  // Spacebar temporarily switches into hand-pan mode (ignored while typing or interacting with controls)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" || pendingText || isImeComposing(e)) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || Boolean(target.closest(INTERACTIVE_SPACE_TARGET_SELECTOR)))
      ) {
        return;
      }
      e.preventDefault();
      setSpaceHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [pendingText]);

  // Non-passive wheel zoom so trackpad pinch & wheel scroll zoom cleanly without scrolling behind modal
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      const factor = e.ctrlKey ? -e.deltaY * 0.01 : -Math.sign(e.deltaY) * 0.15;
      onZoomChange(clampAnnotateZoom(zoom + factor), true);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoom, onZoomChange]);

  const toNormalizedPoint = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const frame = frameRef.current;
    if (!frame) return { x: 0.5, y: 0.5 };
    const rect = frame.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    return {
      x: clamp01((clientX - rect.left) / width),
      y: clamp01((clientY - rect.top) / height),
    };
  }, []);

  const commitPendingText = useCallback(() => {
    const cur = pendingTextRef.current;
    if (!cur) return;
    pendingTextRef.current = null;
    setPendingText(null);
    const trimmed = cur.value.trim();
    if (trimmed) {
      onAddOp({
        id: `op-text-${crypto.randomUUID()}`,
        kind: "text",
        colorId,
        x: cur.x,
        y: cur.y,
        text: trimmed,
      });
    }
  }, [colorId, onAddOp]);

  const effectivePanMode = tool === "pan" || spaceHeld;

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    if ((e.target as HTMLElement | null)?.closest("[data-annotate-text-editor]")) return;

    if (effectivePanMode || e.button === 1) {
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      setGesture({
        kind: "pan",
        startClientX: e.clientX,
        startClientY: e.clientY,
        originX: pan.x,
        originY: pan.y,
      });
      return;
    }

    const pt = toNormalizedPoint(e.clientX, e.clientY);

    if (tool === "step") {
      e.preventDefault();
      onAddOp({
        id: `op-step-${crypto.randomUUID()}`,
        kind: "step",
        colorId,
        x: pt.x,
        y: pt.y,
        index: nextStepPinIndex(ops),
      });
      return;
    }

    if (tool === "text") {
      e.preventDefault();
      if (pendingText?.value.trim()) {
        commitPendingText();
      }
      setPendingText({ x: pt.x, y: pt.y, value: "" });
      return;
    }

    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    if (tool === "rect" || tool === "arrow" || tool === "redact" || tool === "crop") {
      setGesture({ kind: tool, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!gesture) return;
    if (gesture.kind === "pan") {
      onPanChange({
        x: gesture.originX + (e.clientX - gesture.startClientX),
        y: gesture.originY + (e.clientY - gesture.startClientY),
      });
      return;
    }
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    setGesture((prev) => (prev && prev.kind !== "pan" ? { ...prev, x2: pt.x, y2: pt.y } : prev));
  };

  const finishGesture = () => {
    if (!gesture) return;
    const active = gesture;
    setGesture(null);
    if (active.kind === "pan") return;

    if (active.kind === "arrow") {
      const dist = Math.hypot(active.x2 - active.x1, active.y2 - active.y1);
      if (dist >= 0.008) {
        onAddOp({
          id: `op-arrow-${crypto.randomUUID()}`,
          kind: "arrow",
          colorId,
          x1: active.x1,
          y1: active.y1,
          x2: active.x2,
          y2: active.y2,
        });
      }
      return;
    }

    const rect = normalizeRect(active.x1, active.y1, active.x2, active.y2);
    if (active.kind === "crop") {
      if (rect.w >= 0.04 && rect.h >= 0.04) {
        onCropChange(rect);
      }
      return;
    }

    if (rect.w < 0.006 && rect.h < 0.006) return;

    if (active.kind === "rect") {
      onAddOp({
        id: `op-rect-${crypto.randomUUID()}`,
        kind: "rect",
        colorId,
        rect,
      });
    } else if (active.kind === "redact") {
      onAddOp({
        id: `op-redact-${crypto.randomUUID()}`,
        kind: "redact",
        style: redactStyle,
        rect,
      });
    }
  };

  const natW = naturalSize.w;
  const natH = naturalSize.h;
  const scale = Math.max(1, Math.min(natW, natH) / 640);
  const strokeWidth = Math.max(2.5, 3 * scale);
  const haloWidth = strokeWidth + 2 * scale;
  const stepRadius = Math.max(13, 14 * scale);
  const stepFontSize = Math.round(stepRadius * 1.15);
  const textFontSize = Math.max(14, Math.round(16 * scale));
  const activeCrop =
    gesture?.kind === "crop" ? normalizeRect(gesture.x1, gesture.y1, gesture.x2, gesture.y2) : crop;

  const displayW = Math.max(1, Math.round(natW * zoom));
  const displayH = Math.max(1, Math.round(natH * zoom));

  const stageClassName = [
    styles.stage,
    effectivePanMode ? (gesture?.kind === "pan" ? styles.stagePanning : styles.stagePan) : styles.stageDraw,
  ].join(" ");

  const previewBrush = getBrushPreset(colorId);

  return (
    <div
      ref={stageRef}
      className={stageClassName}
      data-annotate-stage="true"
      data-annotate-fit={fitMode ? "true" : "false"}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishGesture}
      onPointerCancel={finishGesture}
    >
      <div
        ref={frameRef}
        className={styles.canvasFrame}
        data-annotate-frame="true"
        style={{
          width: `${displayW}px`,
          height: `${displayH}px`,
          transform: `translate(${pan.x}px, ${pan.y}px)`,
        }}
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          className={styles.stageImg}
          draggable={false}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
              setImgLoadedState((prev) => ({ src, version: prev.version + 1 }));
            }
          }}
        />

        {hasRedactLayer && (
          <canvas
            ref={redactCanvasRef}
            data-testid="image-annotate-redact-canvas"
            className={styles.redactCanvas}
            aria-hidden="true"
          />
        )}

        <svg
          className={styles.svgOverlay}
          viewBox={`0 0 ${natW} ${natH}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {/* Redact fallback layer when live pixel canvas is unavailable (e.g. decoding/tainted/headless DOM) */}
          {!canvasRendered &&
            redactOps.map((op) => {
              const cls =
                op.style === "solid_dark"
                  ? styles.redactDarkFill
                  : op.style === "solid_light"
                    ? styles.redactLightFill
                    : styles.redactMosaicFill;
              return (
                <rect
                  key={op.id}
                  x={op.rect.x * natW}
                  y={op.rect.y * natH}
                  width={op.rect.w * natW}
                  height={op.rect.h * natH}
                  className={cls}
                  strokeWidth={Math.max(1, scale)}
                />
              );
            })}

          {isDraggingRedact &&
            activeRedactRect &&
            (() => {
              if (canvasRendered) {
                return (
                  <rect
                    x={activeRedactRect.x * natW}
                    y={activeRedactRect.y * natH}
                    width={activeRedactRect.w * natW}
                    height={activeRedactRect.h * natH}
                    className={styles.redactDragOutline}
                    strokeWidth={Math.max(1, scale)}
                  />
                );
              }
              const cls =
                redactStyle === "solid_dark"
                  ? styles.redactDarkFill
                  : redactStyle === "solid_light"
                    ? styles.redactLightFill
                    : styles.redactMosaicFill;
              return (
                <rect
                  x={activeRedactRect.x * natW}
                  y={activeRedactRect.y * natH}
                  width={activeRedactRect.w * natW}
                  height={activeRedactRect.h * natH}
                  className={cls}
                  strokeWidth={Math.max(1, scale)}
                />
              );
            })()}

          {/* Vector pointer annotations */}
          {ops.map((op) => {
            if (op.kind === "redact") return null;
            const brush = getBrushPreset(op.colorId);
            if (op.kind === "rect") {
              return (
                <g key={op.id}>
                  <rect
                    x={op.rect.x * natW}
                    y={op.rect.y * natH}
                    width={op.rect.w * natW}
                    height={op.rect.h * natH}
                    fill="none"
                    stroke={brush.halo}
                    strokeWidth={haloWidth}
                  />
                  <rect
                    x={op.rect.x * natW}
                    y={op.rect.y * natH}
                    width={op.rect.w * natW}
                    height={op.rect.h * natH}
                    fill="none"
                    stroke={brush.stroke}
                    strokeWidth={strokeWidth}
                  />
                </g>
              );
            }
            if (op.kind === "arrow") {
              const x1 = op.x1 * natW;
              const y1 = op.y1 * natH;
              const x2 = op.x2 * natW;
              const y2 = op.y2 * natH;
              const headLen = Math.min(Math.hypot(x2 - x1, y2 - y1) * 0.45, Math.max(14, 16 * scale));
              return (
                <g key={op.id}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={brush.halo}
                    strokeWidth={haloWidth}
                    strokeLinecap="round"
                  />
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={brush.stroke}
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                  />
                  <polygon
                    points={buildArrowHeadPoints(x1, y1, x2, y2, headLen)}
                    fill={brush.stroke}
                    stroke={brush.halo}
                    strokeWidth={Math.max(1.2, 1.5 * scale)}
                  />
                </g>
              );
            }
            if (op.kind === "step") {
              const cx = op.x * natW;
              const cy = op.y * natH;
              return (
                <g key={op.id}>
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stepRadius}
                    fill={brush.stroke}
                    stroke={brush.halo}
                    strokeWidth={Math.max(2, 2.2 * scale)}
                  />
                  <text
                    x={cx}
                    y={cy}
                    fill={brush.ink}
                    fontSize={stepFontSize}
                    fontWeight="600"
                    textAnchor="middle"
                    dominantBaseline="central"
                  >
                    {op.index}
                  </text>
                </g>
              );
            }
            if (op.kind === "text") {
              const tx = op.x * natW;
              const ty = op.y * natH;
              const padX = 8 * scale;
              const estWidth = estimateAnnotateTextWidth(op.text, textFontSize) + padX * 2;
              const boxH = textFontSize + 8 * scale;
              return (
                <g key={op.id}>
                  <rect
                    x={tx}
                    y={ty - boxH / 2}
                    width={estWidth}
                    height={boxH}
                    rx={Math.max(4, 6 * scale)}
                    fill={brush.stroke}
                    stroke={brush.halo}
                    strokeWidth={Math.max(1.5, 1.8 * scale)}
                  />
                  <text
                    x={tx + padX}
                    y={ty}
                    fill={brush.ink}
                    fontSize={textFontSize}
                    fontWeight="600"
                    dominantBaseline="central"
                  >
                    {op.text}
                  </text>
                </g>
              );
            }
            return null;
          })}

          {/* Live in-progress stroke preview */}
          {gesture?.kind === "rect" &&
            (() => {
              const r = normalizeRect(gesture.x1, gesture.y1, gesture.x2, gesture.y2);
              return (
                <rect
                  x={r.x * natW}
                  y={r.y * natH}
                  width={r.w * natW}
                  height={r.h * natH}
                  fill="none"
                  stroke={previewBrush.stroke}
                  strokeWidth={strokeWidth}
                />
              );
            })()}
          {gesture?.kind === "arrow" && (
            <line
              x1={gesture.x1 * natW}
              y1={gesture.y1 * natH}
              x2={gesture.x2 * natW}
              y2={gesture.y2 * natH}
              stroke={previewBrush.stroke}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          )}

          {/* Crop region overlay */}
          {activeCrop && (
            <g>
              <path
                className={styles.cropMask}
                fillRule="evenodd"
                d={`M0,0 H${natW} V${natH} H0 Z M${activeCrop.x * natW},${activeCrop.y * natH} H${(activeCrop.x + activeCrop.w) * natW} V${(activeCrop.y + activeCrop.h) * natH} H${activeCrop.x * natW} Z`}
              />
              <rect
                x={activeCrop.x * natW}
                y={activeCrop.y * natH}
                width={activeCrop.w * natW}
                height={activeCrop.h * natH}
                className={styles.cropFrame}
                strokeWidth={Math.max(2, 2.5 * scale)}
              />
              {[
                [activeCrop.x, activeCrop.y],
                [activeCrop.x + activeCrop.w, activeCrop.y],
                [activeCrop.x, activeCrop.y + activeCrop.h],
                [activeCrop.x + activeCrop.w, activeCrop.y + activeCrop.h],
              ].map(([hx, hy], idx) => (
                <circle
                  key={idx}
                  cx={hx! * natW}
                  cy={hy! * natH}
                  r={Math.max(5, 6 * scale)}
                  className={styles.cropHandle}
                  strokeWidth={Math.max(1.5, 2 * scale)}
                />
              ))}
            </g>
          )}
        </svg>

        {pendingText && (
          <div
            data-annotate-text-editor="true"
            className={styles.textEditorFloat}
            style={{ left: `${pendingText.x * 100}%`, top: `${pendingText.y * 100}%` }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <input
              ref={textInputRef}
              type="text"
              className={styles.textInput}
              aria-label={tr("cm.annotate.toolText")}
              placeholder={tr("cm.annotate.textPlaceholder")}
              value={pendingText.value}
              onChange={(e) => setPendingText((cur) => (cur ? { ...cur, value: e.target.value } : null))}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  commitPendingText();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setPendingText(null);
                }
              }}
            />
            <button
              type="button"
              className={styles.toolBtn}
              aria-label={tr("cm.annotate.textConfirm")}
              title={tr("cm.annotate.textConfirm")}
              onClick={commitPendingText}
            >
              <Check size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.toolBtn}
              aria-label={tr("cm.annotate.textCancel")}
              title={tr("cm.annotate.textCancel")}
              onClick={() => setPendingText(null)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
