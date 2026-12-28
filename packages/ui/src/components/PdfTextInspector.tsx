import type { PdfFreeTextDraftItem, PdfFreeTextSize, PdfInkColor } from "@veloom/shared";
import { Check, Loader2, Trash2, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import extras from "./PdfWorkbenchExtras.module.css";

export interface PdfFreeTextUiItem extends PdfFreeTextDraftItem {
  id: string;
}

export interface PdfTextInspectorProps {
  compact?: boolean;
  overlay?: boolean;
  saving: boolean;
  draftText: string;
  fontSizePt: PdfFreeTextSize;
  color: PdfInkColor;
  items: PdfFreeTextUiItem[];
  onDraftTextChange: (value: string) => void;
  onFontSizeChange: (size: PdfFreeTextSize) => void;
  onColorChange: (color: PdfInkColor) => void;
  onRemoveItem: (id: string) => void;
  onClearItems: () => void;
  onApply: (saveAsCopy: boolean) => Promise<boolean>;
  onClose: () => void;
}

const FONT_SIZES = [
  { value: 11, labelKey: "sf.pdf.text.sizeSmall" },
  { value: 14, labelKey: "sf.pdf.text.sizeMedium" },
  { value: 18, labelKey: "sf.pdf.text.sizeLarge" },
] as const;

const INK_OPTIONS = [
  { value: "black", labelKey: "sf.pdf.text.colorBlack", dotClass: extras.inkBlack! },
  { value: "blue", labelKey: "sf.pdf.text.colorBlue", dotClass: extras.inkBlue! },
  { value: "red", labelKey: "sf.pdf.text.colorRed", dotClass: extras.inkRed! },
] as const;

export function PdfTextInspector({
  compact = false,
  overlay = false,
  saving,
  draftText,
  fontSizePt,
  color,
  items,
  onDraftTextChange,
  onFontSizeChange,
  onColorChange,
  onRemoveItem,
  onClearItems,
  onApply,
  onClose,
}: PdfTextInspectorProps) {
  const { t } = useT();

  return (
    <aside
      className={`vl-pdf-inspector${compact || overlay ? " is-compact" : ""}`}
      aria-label={t("sf.pdf.text.title")}
    >
      <div className="vl-pdf-inspector-head">
        <strong className="vl-pdf-inspector-title">{t("sf.pdf.text.title")}</strong>
        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      <div className="vl-pdf-inspector-body">
        <p className="vl-pdf-inspector-hint">{t("sf.pdf.text.hint")}</p>

        <label className="vl-pdf-form-field">
          <span className="vl-pdf-form-label">{t("sf.pdf.text.contentLabel")}</span>
          <textarea
            className="vl-pdf-annot-edit-area"
            rows={2}
            value={draftText}
            placeholder={t("sf.pdf.text.placeholder")}
            onChange={(e) => onDraftTextChange(e.target.value)}
          />
        </label>

        <div className="vl-pdf-form-field">
          <span className="vl-pdf-form-label">{t("sf.pdf.text.sizeLabel")}</span>
          <div className={extras.optionGroup}>
            {FONT_SIZES.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`${extras.sizeChip}${fontSizePt === opt.value ? ` ${extras.sizeChipActive}` : ""}`}
                onClick={() => onFontSizeChange(opt.value)}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>
        </div>

        <div className="vl-pdf-form-field">
          <span className="vl-pdf-form-label">{t("sf.pdf.text.colorLabel")}</span>
          <div className={extras.optionGroup}>
            {INK_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`${extras.inkChip}${color === opt.value ? ` ${extras.inkChipActive}` : ""}`}
                onClick={() => onColorChange(opt.value)}
              >
                <span className={`${extras.inkDot} ${opt.dotClass}`} aria-hidden="true" />
                <span>{t(opt.labelKey)}</span>
              </button>
            ))}
          </div>
        </div>

        {items.length > 0 && (
          <div className="vl-pdf-form-field">
            <span className="vl-pdf-form-label">{t("sf.pdf.text.draftCount", { count: items.length })}</span>
            <div className={extras.draftList}>
              {items.map((item) => (
                <div key={item.id} className={extras.draftItem}>
                  <span className={extras.draftItemText}>
                    P{item.page} · {item.text}
                  </span>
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
          onClick={() => void onApply(false)}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
          <span>{t("sf.pdf.text.applyBtn")}</span>
        </button>
      </div>
    </aside>
  );
}
