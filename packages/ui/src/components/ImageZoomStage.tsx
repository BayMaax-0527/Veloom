import { useCallback, useEffect, useRef, useState } from "react";
import { CanvasZoomBar } from "./CanvasZoomBar.js";
import styles from "./CanvasZoomBar.module.css";

export interface ImageZoomStageProps {
  src: string;
  alt: string;
  compact?: boolean;
  /** Optional controlled zoom value (e.g. synced with header/statusbar). */
  zoom?: number;
  onZoomChange?: (next: number) => void;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const STEP = 0.2;

function clampZoom(v: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(v.toFixed(2))));
}

export function ImageZoomStage({ src, alt, compact = false, zoom, onZoomChange }: ImageZoomStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [internalZoom, setInternalZoom] = useState(1);
  const [fitMode, setFitMode] = useState(true);
  const [fitScale, setFitScale] = useState(1);
  const activeZoom = zoom ?? internalZoom;
  const lastEmittedZoomRef = useRef<number | undefined>(zoom);

  const setZoomValue = useCallback(
    (next: number) => {
      const clamped = clampZoom(next);
      lastEmittedZoomRef.current = clamped;
      if (onZoomChange) onZoomChange(clamped);
      else setInternalZoom(clamped);
    },
    [onZoomChange]
  );

  // Sync controlled zoom changes from external header buttons: leave fit mode when externally changed
  useEffect(() => {
    if (zoom !== undefined && zoom !== lastEmittedZoomRef.current) {
      lastEmittedZoomRef.current = zoom;
      setFitMode(false);
    }
  }, [zoom]);

  const recomputeFit = useCallback(() => {
    const stage = stageRef.current;
    const img = imgRef.current;
    if (!stage || !img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return;
    const pad = compact ? 24 : 32;
    const availW = Math.max(80, stage.clientWidth - pad);
    const availH = Math.max(80, stage.clientHeight - pad);
    const ratio = Math.min(1, availW / img.naturalWidth, availH / img.naturalHeight);
    setFitScale(clampZoom(ratio));
  }, [compact]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(recomputeFit);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [recomputeFit]);

  const effectiveZoom = fitMode ? fitScale : activeZoom;

  const handleZoomIn = () => {
    const base = fitMode ? fitScale : activeZoom;
    setFitMode(false);
    setZoomValue(base + STEP);
  };

  const handleZoomOut = () => {
    const base = fitMode ? fitScale : activeZoom;
    setFitMode(false);
    setZoomValue(base - STEP);
  };

  const handleReset = () => {
    setFitMode(false);
    setZoomValue(1);
  };

  const handleFit = () => {
    recomputeFit();
    setFitMode(true);
    setZoomValue(1);
  };

  return (
    <div className={styles.stageHost}>
      <div ref={stageRef} className={`${styles.imageStage}${compact ? ` ${styles.imageStageCompact}` : ""}`}>
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          onLoad={recomputeFit}
          className={`${styles.imageStageImg}${fitMode ? ` ${styles.imageStageImgFit}` : ""}`}
          style={fitMode ? undefined : { zoom: activeZoom }}
        />
      </div>
      <CanvasZoomBar
        zoom={effectiveZoom}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        fitActive={fitMode}
        compact={compact}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onReset={handleReset}
        onFit={handleFit}
      />
    </div>
  );
}
