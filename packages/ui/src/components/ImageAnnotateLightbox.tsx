import * as RadixDialog from "@radix-ui/react-dialog";
import {
  ArrowUpRight,
  Check,
  CircleDot,
  Copy,
  Crop,
  EyeOff,
  Hand,
  Maximize2,
  MessageSquarePlus,
  RotateCcw,
  ShieldCheck,
  Square,
  Trash2,
  Type,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./ImageAnnotate.module.css";
import {
  ANNOTATE_MAX_ZOOM,
  ANNOTATE_MIN_ZOOM,
  clampAnnotateZoom,
  ImageAnnotateCanvas,
} from "./ImageAnnotateCanvas.js";
import { copyImageDataUrlToClipboard, rasterizeAnnotatedImage } from "./ImageAnnotateRaster.js";
import {
  type BrushColorId,
  getImageAnnotateDraft,
  IMAGE_ANNOTATE_BRUSHES,
  type ImageAnnotateMode,
  type ImageAnnotateOp,
  type ImageAnnotateSnapshot,
  type ImageAnnotateTool,
  type NormalizedRect,
  type RasterizedImageResult,
  type RedactStyle,
  setImageAnnotateDraft,
} from "./ImageAnnotateTypes.js";

export interface ImageAnnotateLightboxProps {
  src: string;
  alt: string;
  mode?: ImageAnnotateMode;
  attachmentId?: string;
  mimeType?: string;
  /** True when the pending composer attachment currently carries a local disk path. */
  hadLocalPath?: boolean;
  onClose: () => void;
  /** Mode A ("inspect"): confirms an implicit annotated clone to send into the active composer. */
  onAskWithAnnotations?: (result: RasterizedImageResult) => void;
  /** Mode B ("compose"): saves burned-in redactions/crop/annotations onto the unsent composer draft. */
  onSaveComposeEdit?: (result: RasterizedImageResult) => void;
}

export function ImageAnnotateLightbox({
  src,
  alt,
  mode = "inspect",
  attachmentId,
  mimeType = "image/png",
  hadLocalPath = false,
  onClose,
  onAskWithAnnotations,
  onSaveComposeEdit,
}: ImageAnnotateLightboxProps) {
  const { t: tr } = useT();
  const isCompose = mode === "compose";

  // Restore in-memory unredacted original + vector op stack when re-editing an unsent compose attachment.
  const initialDraft = isCompose && attachmentId ? getImageAnnotateDraft(attachmentId) : undefined;
  const baseSrc = initialDraft?.originalSrc ?? src;
  const baseMime = initialDraft?.originalMimeType ?? mimeType;
  const baseName = initialDraft?.originalName ?? alt;

  const [tool, setTool] = useState<ImageAnnotateTool>("pan");
  const [colorId, setColorId] = useState<BrushColorId>("red");
  const [redactStyle, setRedactStyle] = useState<RedactStyle>("mosaic");
  const [ops, setOps] = useState<ImageAnnotateOp[]>(() =>
    initialDraft ? initialDraft.ops.map((op) => ({ ...op })) : []
  );
  const [crop, setCrop] = useState<NormalizedRect | null>(() =>
    initialDraft?.crop ? { ...initialDraft.crop } : null
  );
  const [undoStack, setUndoStack] = useState<ImageAnnotateSnapshot[]>([]);
  const [dirty, setDirty] = useState(false);
  const [fitMode, setFitMode] = useState(true);
  const [fitScale, setFitScale] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [busy, setBusy] = useState(false);
  const [copiedImg, setCopiedImg] = useState(false);
  const [textEditing, setTextEditing] = useState(false);
  const cancelTextRef = useRef<(() => void) | null>(null);

  const effectiveZoom = fitMode ? fitScale : zoom;
  const hasAnnotations = ops.length > 0 || crop !== null;

  const pushUndoSnapshot = useCallback(() => {
    setUndoStack((prev) => [...prev.slice(-39), { ops: ops.map((o) => ({ ...o })), crop }]);
  }, [ops, crop]);

  const handleAddOp = useCallback(
    (op: ImageAnnotateOp) => {
      pushUndoSnapshot();
      setOps((prev) => [...prev, op]);
      setDirty(true);
    },
    [pushUndoSnapshot]
  );

  const handleCropChange = useCallback(
    (nextCrop: NormalizedRect | null) => {
      pushUndoSnapshot();
      setCrop(nextCrop);
      setDirty(true);
    },
    [pushUndoSnapshot]
  );

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1]!;
      setOps(last.ops);
      setCrop(last.crop);
      setDirty(true);
      return prev.slice(0, -1);
    });
  }, []);

  const handleClear = useCallback(() => {
    if (!hasAnnotations) return;
    pushUndoSnapshot();
    setOps([]);
    setCrop(null);
    setDirty(true);
  }, [hasAnnotations, pushUndoSnapshot]);

  // Cmd/Ctrl+Z undo inside lightbox (ignored while inline text input is focused)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (textEditing || isImeComposing(e)) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        if (undoStack.length > 0) {
          e.preventDefault();
          handleUndo();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleUndo, textEditing, undoStack.length]);

  const handleZoomChange = useCallback((nextZoom: number, exitFit = true) => {
    if (exitFit) setFitMode(false);
    setZoom(clampAnnotateZoom(nextZoom));
  }, []);

  const handleFit = () => {
    setFitMode(true);
    setZoom(fitScale);
    setPan({ x: 0, y: 0 });
  };

  const handleActualSize = () => {
    setFitMode(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handleCopyImage = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const targetUrl = hasAnnotations
        ? (await rasterizeAnnotatedImage({ src: baseSrc, ops, crop })).dataUrl
        : baseSrc;
      const ok = await copyImageDataUrlToClipboard(targetUrl);
      if (ok) {
        setCopiedImg(true);
        pushFloatingToast(tr("cm.annotate.copiedImage"), { tone: "success" });
        window.setTimeout(() => setCopiedImg(false), 1500);
      } else {
        pushFloatingToast(tr("cm.annotate.copyImageFailed"), { tone: "error" });
      }
    } catch {
      pushFloatingToast(tr("cm.annotate.copyImageFailed"), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmInspectFollowUp = async () => {
    if (busy || !hasAnnotations || !onAskWithAnnotations) return;
    setBusy(true);
    try {
      const result = await rasterizeAnnotatedImage({ src: baseSrc, ops, crop: null });
      onAskWithAnnotations(result);
      pushFloatingToast(tr("cm.annotate.followUpAdded"), { tone: "success" });
      onClose();
    } catch {
      pushFloatingToast(tr("cm.annotate.saveFailed"), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmComposeSave = async () => {
    if (busy || !onSaveComposeEdit) return;
    setBusy(true);
    try {
      const result = await rasterizeAnnotatedImage({ src: baseSrc, ops, crop });
      if (attachmentId) {
        setImageAnnotateDraft(attachmentId, {
          originalSrc: baseSrc,
          originalMimeType: baseMime,
          originalName: baseName,
          ops,
          crop,
        });
      }
      onSaveComposeEdit(result);
      pushFloatingToast(tr("cm.annotate.redactedApplied"), { tone: "success" });
      onClose();
    } catch {
      pushFloatingToast(tr("cm.annotate.saveFailed"), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const titleText = tr("cm.att.imagePreviewAria", { alt });
  const showBrushColors = tool === "rect" || tool === "arrow" || tool === "step" || tool === "text";

  return (
    <RadixDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <RadixDialog.Portal>
        <RadixDialog.Content
          className={styles.overlay}
          aria-modal="true"
          aria-label={titleText}
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            if (isImeComposing(e)) {
              e.preventDefault();
              return;
            }
            if (textEditing) {
              e.preventDefault();
              cancelTextRef.current?.();
            }
          }}
        >
          <RadixDialog.Title className={styles.visuallyHidden}>{titleText}</RadixDialog.Title>

          {/* Top Bar: Title, Zoom Controls, Close */}
          <div className={styles.topBar}>
            <div className={styles.titleCapsule}>
              <span className={styles.titleText}>{alt}</span>
              {isCompose && hadLocalPath && (
                <span className={styles.privacyBadge}>
                  <ShieldCheck size={12} aria-hidden="true" />
                  <span>{tr("cm.annotate.toolRedact")}</span>
                </span>
              )}
            </div>

            <div className={styles.topControls}>
              <div className={styles.zoomCapsule}>
                <button
                  type="button"
                  className={styles.toolBtn}
                  aria-label={tr("cm.annotate.zoomOut")}
                  title={tr("cm.annotate.zoomOut")}
                  disabled={effectiveZoom <= ANNOTATE_MIN_ZOOM}
                  onClick={() => handleZoomChange(effectiveZoom - 0.25, true)}
                >
                  <ZoomOut size={14} aria-hidden="true" />
                </button>
                <span className={styles.zoomPct}>{Math.round(effectiveZoom * 100)}%</span>
                <button
                  type="button"
                  className={styles.toolBtn}
                  aria-label={tr("cm.annotate.zoomIn")}
                  title={tr("cm.annotate.zoomIn")}
                  disabled={effectiveZoom >= ANNOTATE_MAX_ZOOM}
                  onClick={() => handleZoomChange(effectiveZoom + 0.25, true)}
                >
                  <ZoomIn size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`${styles.toolBtn}${fitMode ? ` ${styles.toolBtnActive}` : ""}`}
                  aria-pressed={fitMode}
                  onClick={handleFit}
                >
                  <Maximize2 size={12} aria-hidden="true" />
                  <span>{tr("cm.annotate.zoomFit")}</span>
                </button>
                <button
                  type="button"
                  className={`${styles.toolBtn}${!fitMode && Math.abs(effectiveZoom - 1) < 0.01 ? ` ${styles.toolBtnActive}` : ""}`}
                  aria-label={tr("cm.annotate.zoomActual")}
                  onClick={handleActualSize}
                >
                  <span>100%</span>
                </button>
              </div>

              <RadixDialog.Close asChild>
                <button
                  type="button"
                  className={styles.closeBtn}
                  title={tr("cm.att.closeImagePreview")}
                  aria-label={tr("cm.att.closeImagePreview")}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </RadixDialog.Close>
            </div>
          </div>

          {/* Interactive Zoom/Pan & Co-Scaled SVG Annotation Stage */}
          <ImageAnnotateCanvas
            src={baseSrc}
            alt={alt}
            tool={tool}
            colorId={colorId}
            redactStyle={redactStyle}
            ops={ops}
            crop={crop}
            zoom={effectiveZoom}
            fitMode={fitMode}
            pan={pan}
            onZoomChange={handleZoomChange}
            onFitScaleChange={setFitScale}
            onPanChange={setPan}
            onAddOp={handleAddOp}
            onCropChange={handleCropChange}
            onTextEditingChange={setTextEditing}
            cancelTextRef={cancelTextRef}
          />

          {/* Bottom Floating Capsule Toolbar */}
          <div className={styles.bottomDock}>
            {isCompose && tool === "redact" && (
              <div className={styles.hintRow} role="group" aria-label={tr("cm.annotate.toolRedact")}>
                {(
                  [
                    ["mosaic", "cm.annotate.redactMosaic"],
                    ["solid_dark", "cm.annotate.redactSolidDark"],
                    ["solid_light", "cm.annotate.redactSolidLight"],
                  ] as const
                ).map(([styleKey, labelKey]) => (
                  <button
                    key={styleKey}
                    type="button"
                    className={`${styles.toolBtn}${redactStyle === styleKey ? ` ${styles.toolBtnActive}` : ""}`}
                    aria-pressed={redactStyle === styleKey}
                    onClick={() => setRedactStyle(styleKey)}
                  >
                    <span>{tr(labelKey)}</span>
                  </button>
                ))}
              </div>
            )}

            {isCompose && crop && (
              <div className={styles.hintRow}>
                <button type="button" className={styles.toolBtn} onClick={() => handleCropChange(null)}>
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>{tr("cm.annotate.resetCrop")}</span>
                </button>
              </div>
            )}

            {isCompose && hadLocalPath && hasAnnotations && (
              <div className={styles.hintRow} role="note">
                <ShieldCheck size={13} aria-hidden="true" />
                <span>{tr("cm.annotate.detachNotice")}</span>
              </div>
            )}

            {!isCompose && hasAnnotations && (
              <div className={styles.hintRow} role="note">
                <span>{tr("cm.annotate.cloneHint")}</span>
              </div>
            )}

            <div className={styles.toolbar} role="toolbar" aria-label={tr("cm.annotate.toolbarAria")}>
              <div className={styles.toolGroup}>
                <button
                  type="button"
                  className={`${styles.toolBtn}${tool === "pan" ? ` ${styles.toolBtnActive}` : ""}`}
                  aria-pressed={tool === "pan"}
                  aria-label={tr("cm.annotate.toolPan")}
                  title={tr("cm.annotate.toolPan")}
                  onClick={() => setTool("pan")}
                >
                  <Hand size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`${styles.toolBtn}${tool === "rect" ? ` ${styles.toolBtnActive}` : ""}`}
                  aria-pressed={tool === "rect"}
                  aria-label={tr("cm.annotate.toolRect")}
                  title={tr("cm.annotate.toolRect")}
                  onClick={() => setTool("rect")}
                >
                  <Square size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`${styles.toolBtn}${tool === "arrow" ? ` ${styles.toolBtnActive}` : ""}`}
                  aria-pressed={tool === "arrow"}
                  aria-label={tr("cm.annotate.toolArrow")}
                  title={tr("cm.annotate.toolArrow")}
                  onClick={() => setTool("arrow")}
                >
                  <ArrowUpRight size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`${styles.toolBtn}${tool === "step" ? ` ${styles.toolBtnActive}` : ""}`}
                  aria-pressed={tool === "step"}
                  aria-label={tr("cm.annotate.toolStep")}
                  title={tr("cm.annotate.toolStep")}
                  onClick={() => setTool("step")}
                >
                  <CircleDot size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`${styles.toolBtn}${tool === "text" ? ` ${styles.toolBtnActive}` : ""}`}
                  aria-pressed={tool === "text"}
                  aria-label={tr("cm.annotate.toolText")}
                  title={tr("cm.annotate.toolText")}
                  onClick={() => setTool("text")}
                >
                  <Type size={14} aria-hidden="true" />
                </button>
                {isCompose && (
                  <>
                    <button
                      type="button"
                      className={`${styles.toolBtn}${tool === "redact" ? ` ${styles.toolBtnActive}` : ""}`}
                      aria-pressed={tool === "redact"}
                      aria-label={tr("cm.annotate.toolRedact")}
                      title={tr("cm.annotate.toolRedact")}
                      onClick={() => setTool("redact")}
                    >
                      <EyeOff size={14} aria-hidden="true" />
                      <span>{tr("cm.annotate.toolRedact")}</span>
                    </button>
                    <button
                      type="button"
                      className={`${styles.toolBtn}${tool === "crop" ? ` ${styles.toolBtnActive}` : ""}`}
                      aria-pressed={tool === "crop"}
                      aria-label={tr("cm.annotate.toolCrop")}
                      title={tr("cm.annotate.toolCrop")}
                      onClick={() => setTool("crop")}
                    >
                      <Crop size={14} aria-hidden="true" />
                      <span>{tr("cm.annotate.toolCrop")}</span>
                    </button>
                  </>
                )}
              </div>

              {showBrushColors && (
                <>
                  <span className={styles.sep} aria-hidden="true" />
                  <div className={styles.toolGroup} role="group" aria-label={tr("cm.annotate.colorRed")}>
                    {IMAGE_ANNOTATE_BRUSHES.map((brush) => (
                      <button
                        key={brush.id}
                        type="button"
                        className={`${styles.swatchBtn}${colorId === brush.id ? ` ${styles.swatchBtnActive}` : ""}`}
                        aria-label={tr(brush.labelKey)}
                        aria-pressed={colorId === brush.id}
                        title={tr(brush.labelKey)}
                        onClick={() => setColorId(brush.id)}
                      >
                        <span className={`${styles.swatchDot} ${styles[brush.swatchClass]}`} />
                      </button>
                    ))}
                  </div>
                </>
              )}

              <span className={styles.sep} aria-hidden="true" />
              <div className={styles.toolGroup}>
                <button
                  type="button"
                  className={styles.toolBtn}
                  aria-label={tr("cm.annotate.undo")}
                  title={tr("cm.annotate.undo")}
                  disabled={undoStack.length === 0 || busy}
                  onClick={handleUndo}
                >
                  <Undo2 size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.toolBtn}
                  aria-label={tr("cm.annotate.clear")}
                  title={tr("cm.annotate.clear")}
                  disabled={!hasAnnotations || busy}
                  onClick={handleClear}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </div>

              <span className={styles.sep} aria-hidden="true" />
              <div className={styles.toolGroup}>
                <button
                  type="button"
                  className={styles.toolBtn}
                  disabled={busy}
                  onClick={() => void handleCopyImage()}
                >
                  {copiedImg ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  <span>{copiedImg ? tr("cm.common.copied") : tr("cm.annotate.copyImage")}</span>
                </button>

                {!isCompose && hasAnnotations && onAskWithAnnotations && (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={busy}
                    onClick={() => void handleConfirmInspectFollowUp()}
                  >
                    <MessageSquarePlus size={14} aria-hidden="true" />
                    <span>{busy ? tr("cm.annotate.saving") : tr("cm.annotate.askWithAnnotations")}</span>
                  </button>
                )}

                {isCompose && onSaveComposeEdit && (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={busy || (!dirty && !hasAnnotations)}
                    onClick={() => void handleConfirmComposeSave()}
                  >
                    <Check size={14} aria-hidden="true" />
                    <span>{busy ? tr("cm.annotate.saving") : tr("cm.annotate.saveEdits")}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

/** Backward-compatible lightbox export for inspect-only call sites and tests. */
export function AttachmentImageLightbox(props: { src: string; alt: string; onClose: () => void }) {
  return <ImageAnnotateLightbox mode="inspect" {...props} />;
}
