import { Eye, EyeOff, Minus, Plus, Scan } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import styles from "./CanvasZoomBar.module.css";

export interface CanvasZoomBarProps {
  zoom: number;
  minZoom?: number;
  maxZoom?: number;
  fitActive?: boolean;
  fitLabel?: string;
  fitTitle?: string;
  compact?: boolean;
  extraActions?: React.ReactNode;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onReset: () => void;
  onFit: () => void;
}

/**
 * Unified floating canvas zoom bar (Zoom Out / % Reset / Zoom In / Fit / Hide)
 * aligned 1:1 with MindMap's bottom-right ZoomPanel capsule.
 */
export function CanvasZoomBar({
  zoom,
  minZoom = 0.25,
  maxZoom = 3,
  fitActive = false,
  fitLabel,
  fitTitle,
  compact = false,
  extraActions,
  onZoomIn,
  onZoomOut,
  onReset,
  onFit,
}: CanvasZoomBarProps) {
  const { t } = useT();
  const [hidden, setHidden] = useState(false);
  const pct = Math.round(zoom * 100);
  const resolvedFitTitle = fitTitle ?? t("sf.common.zoomFit");
  const dockClass = [
    styles.zoomDock,
    compact ? styles.zoomDockCompact : "",
    hidden ? styles.zoomDockCollapsed : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (hidden) {
    return (
      <div className={dockClass} role="toolbar" aria-label={t("sf.common.zoomBarAria")}>
        <button
          type="button"
          className={styles.zoomBtn}
          title={t("sf.common.showZoomBar")}
          aria-label={t("sf.common.showZoomBar")}
          onClick={() => setHidden(false)}
        >
          <Eye size={13} />
        </button>
      </div>
    );
  }

  return (
    <div className={dockClass} role="toolbar" aria-label={t("sf.common.zoomBarAria")}>
      <button
        type="button"
        className={styles.zoomBtn}
        disabled={zoom <= minZoom + 0.001}
        title={t("sf.common.zoomOut")}
        aria-label={t("sf.common.zoomOut")}
        onClick={onZoomOut}
      >
        <Minus size={13} />
      </button>
      <button
        type="button"
        className={styles.zoomPct}
        title={t("sf.common.zoomReset")}
        aria-label={t("sf.common.zoomReset")}
        onClick={onReset}
      >
        {pct}%
      </button>
      <button
        type="button"
        className={styles.zoomBtn}
        disabled={zoom >= maxZoom - 0.001}
        title={t("sf.common.zoomIn")}
        aria-label={t("sf.common.zoomIn")}
        onClick={onZoomIn}
      >
        <Plus size={13} />
      </button>
      <button
        type="button"
        className={`${styles.zoomBtn}${fitLabel ? ` ${styles.zoomBtnLabeled}` : ""}${fitActive ? ` ${styles.zoomBtnActive}` : ""}`}
        title={resolvedFitTitle}
        aria-label={resolvedFitTitle}
        onClick={onFit}
      >
        <Scan size={13} />
        {fitLabel && <span>{fitLabel}</span>}
      </button>
      {extraActions}
      <button
        type="button"
        className={styles.zoomBtn}
        title={t("sf.common.hideZoomBar")}
        aria-label={t("sf.common.hideZoomBar")}
        onClick={() => setHidden(true)}
      >
        <EyeOff size={13} />
      </button>
    </div>
  );
}
