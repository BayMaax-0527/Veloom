import { ImageOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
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
  const { t } = useT();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [internalZoom, setInternalZoom] = useState(1);
  const [fitMode, setFitMode] = useState(true);
  const [fitScale, setFitScale] = useState(1);
  const [imgBroken, setImgBroken] = useState(false);
  const fitModeRef = useRef(fitMode);
  fitModeRef.current = fitMode;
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

  // Reset to fit mode when switching image sources; leave fit mode only on external zoom changes for the same image
  const prevSrcRef = useRef(src);
  useEffect(() => {
    if (src !== prevSrcRef.current) {
      prevSrcRef.current = src;
      lastEmittedZoomRef.current = zoom;
      fitModeRef.current = true;
      setFitMode(true);
      setFitScale(1);
      setImgBroken(false);
      return;
    }
    if (zoom !== undefined && zoom !== lastEmittedZoomRef.current) {
      lastEmittedZoomRef.current = zoom;
      fitModeRef.current = false;
      setFitMode(false);
    }
  }, [src, zoom]);

  const computeFitScale = useCallback((): number | null => {
    const stage = stageRef.current;
    const img = imgRef.current;
    if (
      !stage ||
      !img ||
      stage.clientWidth <= 0 ||
      stage.clientHeight <= 0 ||
      img.naturalWidth <= 0 ||
      img.naturalHeight <= 0
    ) {
      return null;
    }
    const pad = compact ? 24 : 32;
    const availW = Math.max(80, stage.clientWidth - pad);
    const availH = Math.max(80, stage.clientHeight - pad);
    const ratio = Math.min(1, availW / img.naturalWidth, availH / img.naturalHeight);
    return clampZoom(ratio);
  }, [compact]);

  const recomputeFit = useCallback(
    (forceSync = false): number | null => {
      const nextFit = computeFitScale();
      if (nextFit === null) return null;
      setFitScale(nextFit);
      if (forceSync || fitModeRef.current) {
        setZoomValue(nextFit);
      }
      return nextFit;
    },
    [computeFitScale, setZoomValue]
  );

  useEffect(() => {
    if (src && imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      recomputeFit(true);
    }
  }, [src, recomputeFit]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      recomputeFit();
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [recomputeFit]);

  const effectiveZoom = fitMode ? fitScale : activeZoom;

  const handleZoomIn = () => {
    const base = fitMode ? fitScale : activeZoom;
    fitModeRef.current = false;
    setFitMode(false);
    setZoomValue(base + STEP);
  };

  const handleZoomOut = () => {
    const base = fitMode ? fitScale : activeZoom;
    fitModeRef.current = false;
    setFitMode(false);
    setZoomValue(base - STEP);
  };

  const handleReset = () => {
    fitModeRef.current = false;
    setFitMode(false);
    setZoomValue(1);
  };

  const handleFit = () => {
    fitModeRef.current = true;
    setFitMode(true);
    const computed = recomputeFit(true);
    if (computed === null) {
      setZoomValue(fitScale);
    }
  };

  return (
    <div className={styles.stageHost}>
      <div ref={stageRef} className={`${styles.imageStage}${compact ? ` ${styles.imageStageCompact}` : ""}`}>
        {imgBroken ? (
          <div className="dp-placeholder" role="alert">
            <ImageOff size={18} />
            <span>{t("cm.media.imgUnavailable")}</span>
          </div>
        ) : (
          <img
            ref={imgRef}
            src={src}
            alt={alt}
            onLoad={() => {
              setImgBroken(false);
              recomputeFit();
            }}
            onError={() => setImgBroken(true)}
            className={`${styles.imageStageImg}${fitMode ? ` ${styles.imageStageImgFit}` : ""}`}
            style={fitMode ? undefined : { zoom: activeZoom }}
          />
        )}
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
