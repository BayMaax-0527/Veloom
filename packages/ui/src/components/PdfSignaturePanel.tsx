import type { PdfStampDraftItem } from "@veloom/shared";
import { Check, Eraser, ImagePlus, Loader2, Trash2, X } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import {
  loadSavedPdfSignatures,
  normalizeSignatureImageFile,
  removeSavedPdfSignature,
  savePdfSignature,
} from "./PdfSignatureStorage.js";
import extras from "./PdfWorkbenchExtras.module.css";

export interface PdfStampUiItem extends PdfStampDraftItem {
  id: string;
  dataUrl: string;
  aspect: number;
}

export interface PdfSignaturePanelProps {
  compact?: boolean;
  overlay?: boolean;
  saving: boolean;
  items: PdfStampUiItem[];
  onPlaceSignature: (dataUrl: string) => void;
  onRemoveItem: (id: string) => void;
  onClearItems: () => void;
  onApply: (saveAsCopy: boolean) => Promise<boolean>;
  onClose: () => void;
}

export function PdfSignaturePanel({
  compact = false,
  overlay = false,
  saving,
  items,
  onPlaceSignature,
  onRemoveItem,
  onClearItems,
  onApply,
  onClose,
}: PdfSignaturePanelProps) {
  const { t } = useT();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const drawingRef = useRef(false);
  const [hasStroke, setHasStroke] = useState(false);
  const [savedSigs, setSavedSigs] = useState<string[]>(() => loadSavedPdfSignatures());
  const [saveAsCopy, setSaveAsCopy] = useState(false);
  const [uploadError, setUploadError] = useState("");

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = 480;
    canvas.height = 180;
  }, []);

  function getPt(e: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
      y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
    };
  }

  function clearPad() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasStroke(false);
  }

  function handleSaveAndPlaceDrawn() {
    const canvas = canvasRef.current;
    if (!canvas || !hasStroke) return;
    const dataUrl = canvas.toDataURL("image/png");
    setSavedSigs(savePdfSignature(dataUrl));
    onPlaceSignature(dataUrl);
    clearPad();
  }

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploadError("");
    try {
      const normalized = await normalizeSignatureImageFile(file);
      setSavedSigs(savePdfSignature(normalized));
      onPlaceSignature(normalized);
    } catch {
      setUploadError(t("sf.pdf.stamp.invalidImage"));
    }
  }

  return (
    <section
      className={`vl-pdf-inspector${compact || overlay ? " is-compact" : ""}`}
      aria-label={t("sf.pdf.stamp.title")}
    >
      <div className="vl-pdf-inspector-head">
        <strong className="vl-pdf-inspector-title">{t("sf.pdf.stamp.title")}</strong>
        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      <div className="vl-pdf-inspector-body">
        <p className="vl-pdf-inspector-hint">{t("sf.pdf.stamp.hint")}</p>

        <div className={extras.sigCanvasWrap}>
          <canvas
            ref={canvasRef}
            className={extras.sigCanvas}
            aria-label={t("sf.pdf.stamp.drawAria")}
            onPointerDown={(e) => {
              const ctx = canvasRef.current?.getContext("2d");
              if (!ctx) return;
              drawingRef.current = true;
              const pt = getPt(e);
              const stroke =
                getComputedStyle(document.documentElement)
                  .getPropertyValue("--vl-paper-selection-stroke")
                  .trim() || "black";
              ctx.strokeStyle = stroke;
              ctx.lineWidth = 4;
              ctx.lineCap = "round";
              ctx.lineJoin = "round";
              ctx.beginPath();
              ctx.moveTo(pt.x, pt.y);
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (!drawingRef.current) return;
              const ctx = canvasRef.current?.getContext("2d");
              if (!ctx) return;
              const pt = getPt(e);
              ctx.lineTo(pt.x, pt.y);
              ctx.stroke();
              setHasStroke(true);
            }}
            onPointerUp={() => {
              drawingRef.current = false;
            }}
            onPointerCancel={() => {
              drawingRef.current = false;
            }}
          />
        </div>

        <div className={extras.optionGroup}>
          <button type="button" className="vl-pdf-chip-btn" onClick={clearPad}>
            <Eraser size={12} />
            <span>{t("sf.pdf.stamp.clearPad")}</span>
          </button>
          <button
            type="button"
            className="vl-pdf-chip-btn"
            disabled={!hasStroke}
            onClick={handleSaveAndPlaceDrawn}
          >
            <Check size={12} />
            <span>{t("sf.pdf.stamp.useDrawn")}</span>
          </button>
          <button type="button" className="vl-pdf-chip-btn" onClick={() => fileInputRef.current?.click()}>
            <ImagePlus size={12} />
            <span>{t("sf.pdf.stamp.uploadBtn")}</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg"
            hidden
            onChange={(e) => void handleFileChange(e)}
          />
        </div>

        {uploadError && (
          <p className={extras.redactNotice} role="alert">
            {uploadError}
          </p>
        )}

        {savedSigs.length > 0 && (
          <div className="vl-pdf-form-field">
            <span className="vl-pdf-form-label">{t("sf.pdf.stamp.savedLabel")}</span>
            <div className={extras.sigSlotList}>
              {savedSigs.map((sig, idx) => (
                <div key={`${idx}-${sig.length}`} className={extras.sigSlotCard}>
                  <button
                    type="button"
                    className={extras.sigSlotPreviewBtn}
                    title={t("sf.pdf.stamp.placeHint")}
                    onClick={() => onPlaceSignature(sig)}
                  >
                    <img
                      src={sig}
                      alt={t("sf.pdf.stamp.savedAlt", { index: idx + 1 })}
                      className={extras.sigSlotImg}
                    />
                  </button>
                  <button
                    type="button"
                    className={`icon-btn-sm ${extras.sigSlotDeleteBtn}`}
                    aria-label={t("sf.pdf.deleteAnnotBtn")}
                    onClick={() => setSavedSigs(removeSavedPdfSignature(idx))}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {items.length > 0 && (
          <div className="vl-pdf-form-field">
            <span className="vl-pdf-form-label">{t("sf.pdf.stamp.draftCount", { count: items.length })}</span>
            <div className={extras.draftList}>
              {items.map((item) => (
                <div key={item.id} className={extras.draftItem}>
                  <span className={extras.draftItemText}>P{item.page}</span>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    aria-label={t("sf.pdf.deleteAnnotBtn")}
                    onClick={() => onRemoveItem(item.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="vl-pdf-inspector-footer">
        <div className="vl-pdf-inspector-toggles">
          <label className="vl-pdf-check-label">
            <input
              type="checkbox"
              className="vl-pdf-checkbox"
              checked={saveAsCopy}
              onChange={(e) => setSaveAsCopy(e.target.checked)}
            />
            <span>{t("sf.pdf.saveAsCopy")}</span>
          </label>
          {items.length > 0 && (
            <button type="button" className="vl-pdf-chip-btn" disabled={saving} onClick={onClearItems}>
              <span>{t("sf.pdf.text.clearDrafts")}</span>
            </button>
          )}
        </div>
        <button
          type="button"
          className="vl-pdf-primary-btn"
          disabled={saving || items.length === 0}
          onClick={() => void onApply(saveAsCopy)}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
          <span>{t("sf.pdf.stamp.applyBtn")}</span>
        </button>
      </div>
    </section>
  );
}
