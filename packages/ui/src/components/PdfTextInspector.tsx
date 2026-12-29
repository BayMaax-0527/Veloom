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
    <section
      className={`vl-pdf-floating-bar${compact || overlay ? " is-compact" : ""}`}
      aria-label={t("sf.pdf.text.title")}
    >
      <div className="vl-pdf-floating-bar-row">
        <input
          type="text"
          className="vl-pdf-floating-bar-input"
          value={draftText}
          placeholder={t("sf.pdf.text.placeholder")}
          aria-label={t("sf.pdf.text.contentLabel")}
          title={t("sf.pdf.text.hint")}
          onChange={(e) => onDraftTextChange(e.target.value)}
        />

        <div className={extras.optionGroup} role="group" aria-label={t("sf.pdf.text.sizeLabel")}>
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

        <div className={extras.colorRow} role="group" aria-label={t("sf.pdf.text.colorLabel")}>
          {INK_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`${extras.colorDot} ${opt.dotClass}${color === opt.value ? ` ${extras.colorDotActive}` : ""}`}
              aria-label={t(opt.labelKey)}
              aria-pressed={color === opt.value}
              title={t(opt.labelKey)}
              onClick={() => onColorChange(opt.value)}
            />
          ))}
        </div>

        <span className="vl-pdf-floating-bar-sep" aria-hidden="true" />

        {items.length > 0 && (
          <button type="button" className="vl-pdf-chip-btn" disabled={saving} onClick={onClearItems}>
            <span>{t("sf.pdf.text.clearDrafts")}</span>
          </button>
        )}

        <button
          type="button"
          className="vl-pdf-primary-btn"
          disabled={saving || items.length === 0}
          onClick={() => void onApply(false)}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
          <span>{t("sf.pdf.text.applyBtn")}</span>
        </button>

        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      {items.length > 0 && (
        <div
          className="vl-pdf-floating-bar-drafts"
          role="group"
          aria-label={t("sf.pdf.text.draftCount", { count: items.length })}
        >
          {items.map((item) => (
            <span key={item.id} className="vl-pdf-floating-draft-chip">
              <span>
                P{item.page} · {item.text}
              </span>
              <button
                type="button"
                className="icon-btn-sm"
                aria-label={t("sf.pdf.deleteAnnotBtn")}
                onClick={() => onRemoveItem(item.id)}
              >
                <Trash2 size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
