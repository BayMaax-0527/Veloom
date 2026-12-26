import { ChevronLeft, ChevronRight, Minus, PanelLeft, Plus, Scan } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import styles from "./CanvasPageDock.module.css";
import { CanvasZoomBar, type CanvasZoomBarProps } from "./CanvasZoomBar.js";

export interface CanvasPageDockProps {
  currentPage: number;
  totalPages: number;
  compact?: boolean;
  /** Merge zoom inline into the centered pagination dock (e.g., when both left rail & right inspector are open). */
  mergeZoom?: boolean;
  navAriaLabel: string;
  prevLabel: string;
  nextLabel: string;
  railOpen?: boolean;
  onToggleRail?: () => void;
  /** Optional icon button placed beside the left-rail toggle (e.g., PDF continuous/single scroll switch). */
  extraLeading?: React.ReactNode;
  onGoPage: (page: number) => void;
  /** Optional zoom controller: in wide mode renders CanvasZoomBar bottom-right; when compact or mergeZoom merges inline! */
  zoom?: Omit<CanvasZoomBarProps, "compact">;
}

/**
 * Unified floating bottom canvas navigation dock shared by PPT & PDF:
 * - Wide viewport: bottom-center glass pagination capsule + bottom-right CanvasZoomBar.
 * - Compact right-pane or dual-rail viewport: merges rail toggle + pagination + zoom into a single centered pill.
 */
export function CanvasPageDock({
  currentPage,
  totalPages,
  compact = false,
  mergeZoom = false,
  navAriaLabel,
  prevLabel,
  nextLabel,
  railOpen = false,
  onToggleRail,
  extraLeading,
  onGoPage,
  zoom,
}: CanvasPageDockProps) {
  const { t } = useT();
  const [jumpEditing, setJumpEditing] = useState(false);
  const [jumpDraft, setJumpDraft] = useState(String(currentPage));
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!jumpEditing) setJumpDraft(String(currentPage));
  }, [currentPage, jumpEditing]);

  useEffect(() => {
    if (!jumpEditing) return;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [jumpEditing]);

  function commitJump() {
    const parsed = Number.parseInt(jumpDraft.trim(), 10);
    if (Number.isFinite(parsed) && totalPages > 0) {
      onGoPage(Math.max(1, Math.min(totalPages, parsed)));
    }
    setJumpEditing(false);
  }

  const canNavigate = totalPages > 0;
  const pct = zoom ? Math.round(zoom.zoom * 100) : 100;
  const isMerged = compact || mergeZoom;

  return (
    <>
      <div className={`${styles.dockLayer}${compact ? ` ${styles.dockLayerCompact}` : ""}`}>
        <div
          className={`${styles.pageDock}${compact ? ` ${styles.pageDockCompact}` : ""}`}
          role="group"
          aria-label={navAriaLabel}
        >
          {(onToggleRail || extraLeading) && (
            <>
              {onToggleRail && (
                <button
                  type="button"
                  className={`${styles.dockBtn}${railOpen ? ` ${styles.dockBtnActive}` : ""}`}
                  title={t("sf.office.toggleThumbRail")}
                  aria-label={t("sf.office.toggleThumbRail")}
                  aria-pressed={railOpen}
                  onClick={onToggleRail}
                >
                  <PanelLeft size={13} />
                </button>
              )}
              {extraLeading}
              <span className={styles.dockSep} aria-hidden="true" />
            </>
          )}

          <button
            type="button"
            className={styles.dockBtn}
            disabled={!canNavigate || currentPage <= 1}
            title={prevLabel}
            aria-label={prevLabel}
            onClick={() => onGoPage(currentPage - 1)}
          >
            <ChevronLeft size={13} />
          </button>

          {jumpEditing ? (
            <span className={styles.pageJumpForm}>
              <input
                ref={inputRef}
                type="text"
                inputMode="numeric"
                className={styles.pageJumpInput}
                aria-label={t("sf.pdf.jumpPageAria")}
                title={t("sf.pdf.jumpPageTitle")}
                value={jumpDraft}
                onChange={(e) => setJumpDraft(e.target.value.replace(/[^\d]/g, ""))}
                onBlur={commitJump}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitJump();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setJumpDraft(String(currentPage));
                    setJumpEditing(false);
                  }
                }}
              />
              <span>/ {totalPages || "—"}</span>
            </span>
          ) : (
            <button
              type="button"
              className={styles.pageReadout}
              disabled={!canNavigate}
              title={t("sf.pdf.jumpPageTitle")}
              aria-label={t("sf.pdf.jumpPageAria")}
              onClick={() => {
                setJumpDraft(String(currentPage));
                setJumpEditing(true);
              }}
            >
              {canNavigate ? currentPage : 0} / {totalPages || "—"}
            </button>
          )}

          <button
            type="button"
            className={styles.dockBtn}
            disabled={!canNavigate || currentPage >= totalPages}
            title={nextLabel}
            aria-label={nextLabel}
            onClick={() => onGoPage(currentPage + 1)}
          >
            <ChevronRight size={13} />
          </button>

          {isMerged && zoom && (
            <>
              <span className={styles.dockSep} aria-hidden="true" />
              <button
                type="button"
                className={styles.dockBtn}
                disabled={zoom.zoom <= (zoom.minZoom ?? 0.25) + 0.001}
                title={t("sf.common.zoomOut")}
                aria-label={t("sf.common.zoomOut")}
                onClick={zoom.onZoomOut}
              >
                <Minus size={12} />
              </button>
              <button
                type="button"
                className={styles.zoomPctCompact}
                title={t("sf.common.zoomReset")}
                aria-label={t("sf.common.zoomReset")}
                onClick={zoom.onReset}
              >
                {pct}%
              </button>
              <button
                type="button"
                className={styles.dockBtn}
                disabled={zoom.zoom >= (zoom.maxZoom ?? 3) - 0.001}
                title={t("sf.common.zoomIn")}
                aria-label={t("sf.common.zoomIn")}
                onClick={zoom.onZoomIn}
              >
                <Plus size={12} />
              </button>
              {!compact && (
                <button
                  type="button"
                  className={`${styles.dockBtn}${zoom.fitLabel ? ` ${styles.dockBtnLabeled}` : ""}${zoom.fitActive ? ` ${styles.dockBtnActive}` : ""}`}
                  title={zoom.fitTitle ?? t("sf.common.zoomFit")}
                  aria-label={zoom.fitTitle ?? t("sf.common.zoomFit")}
                  onClick={zoom.onFit}
                >
                  <Scan size={12} />
                  {zoom.fitLabel && <span>{zoom.fitLabel}</span>}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {!isMerged && zoom && <CanvasZoomBar {...zoom} compact={false} />}
    </>
  );
}
