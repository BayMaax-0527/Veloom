import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { CanvasZoomBar } from "./CanvasZoomBar.js";
import styles from "./CanvasZoomBar.module.css";
import { SandboxHtmlFrame } from "./SandboxHtmlFrame.js";

export interface HtmlPreviewStageProps {
  html: string;
  title: string;
  frameKey?: string | number;
  compact?: boolean;
}

const MIN_ZOOM = 0.4;
const MAX_ZOOM = 2.5;
const STEP = 0.15;
const DESKTOP_FIT_WIDTH = 1080;

function clampZoom(v: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(v.toFixed(2))));
}

export function HtmlPreviewStage({ html, title, frameKey, compact = false }: HtmlPreviewStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const [zoom, setZoom] = useState(1);
  const [fitMode, setFitMode] = useState(false);

  const measureStage = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    const cs = window.getComputedStyle(el);
    const padX = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0);
    const padY = (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.paddingBottom) || 0);
    setStageSize({
      w: Math.max(0, Math.floor(el.clientWidth - padX)),
      h: Math.max(0, Math.floor(el.clientHeight - padY)),
    });
  }, []);

  useEffect(() => {
    measureStage();
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureStage);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureStage]);

  const computeFitZoom = useCallback(() => {
    if (stageSize.w <= 0 || stageSize.w >= DESKTOP_FIT_WIDTH) return 1;
    const snapped = Math.floor((stageSize.w / DESKTOP_FIT_WIDTH) * 20) / 20;
    return clampZoom(Math.max(0.5, Math.min(1, snapped)));
  }, [stageSize.w]);

  const activeZoom = fitMode ? computeFitZoom() : zoom;
  const isScaled = Math.abs(activeZoom - 1) > 0.001 && stageSize.w > 0 && stageSize.h > 0;

  let viewportStyle: React.CSSProperties | undefined;
  let frameStyle: React.CSSProperties | undefined;
  if (isScaled) {
    if (activeZoom < 1) {
      // Zoomed out: fill stage visually while giving the HTML page a wider logical viewport
      viewportStyle = { width: stageSize.w, height: stageSize.h };
      frameStyle = {
        width: Math.round(stageSize.w / activeZoom),
        height: Math.round(stageSize.h / activeZoom),
        transform: `scale(${activeZoom})`,
        transformOrigin: "0 0",
      };
    } else {
      // Zoomed in: expand scrollable viewport so both X and Y scroll naturally
      viewportStyle = {
        width: Math.round(stageSize.w * activeZoom),
        height: Math.round(stageSize.h * activeZoom),
      };
      frameStyle = {
        width: stageSize.w,
        height: stageSize.h,
        transform: `scale(${activeZoom})`,
        transformOrigin: "0 0",
      };
    }
  }

  return (
    <div className={styles.stageHost}>
      <div ref={stageRef} className={styles.htmlStage}>
        <div
          className={`${styles.htmlViewport}${isScaled ? ` ${styles.htmlViewportScaled}` : ""}`}
          style={viewportStyle}
        >
          <div style={frameStyle ?? { width: "100%", height: "100%" }}>
            <SandboxHtmlFrame
              key={frameKey}
              className={styles.htmlFrame}
              title={title}
              html={html}
              mode="raw"
            />
          </div>
        </div>
      </div>
      <CanvasZoomBar
        zoom={activeZoom}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        fitActive={fitMode}
        compact={compact}
        onZoomIn={() => {
          setFitMode(false);
          setZoom(clampZoom(activeZoom + STEP));
        }}
        onZoomOut={() => {
          setFitMode(false);
          setZoom(clampZoom(activeZoom - STEP));
        }}
        onReset={() => {
          setFitMode(false);
          setZoom(1);
        }}
        onFit={() => {
          setFitMode(true);
          setZoom(computeFitZoom());
        }}
      />
    </div>
  );
}
