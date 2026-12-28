import type { PdfRegionRect } from "@veloom/shared";
import { Check, Loader2, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import extras from "./PdfWorkbenchExtras.module.css";

export interface PdfRedactionUiItem {
  id: string;
  page: number;
  rect: PdfRegionRect;
}

export interface PdfRedactPanelProps {
  compact?: boolean;
  overlay?: boolean;
  saving: boolean;
  items: PdfRedactionUiItem[];
  onRemoveItem: (id: string) => void;
  onClearItems: () => void;
  onApply: (saveAsCopy: boolean) => Promise<boolean>;
  onClose: () => void;
}

export function PdfRedactPanel({
  compact = false,
  overlay = false,
  saving,
  items,
  onRemoveItem,
  onClearItems,
  onApply,
  onClose,
}: PdfRedactPanelProps) {
  const { t } = useT();
  const [saveAsCopy, setSaveAsCopy] = useState(true);

  return (
    <aside
      className={`vl-pdf-inspector${compact || overlay ? " is-compact" : ""}`}
      aria-label={t("sf.pdf.redact.title")}
    >
      <div className="vl-pdf-inspector-head">
        <strong className="vl-pdf-inspector-title">{t("sf.pdf.redact.title")}</strong>
        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      <div className="vl-pdf-inspector-body">
        <p className={extras.redactNotice}>{t("sf.pdf.redact.warning")}</p>
        <p className="vl-pdf-inspector-hint">{t("sf.pdf.redact.hint")}</p>

        {items.length > 0 && (
          <div className="vl-pdf-form-field">
            <span className="vl-pdf-form-label">
              {t("sf.pdf.redact.draftCount", { count: items.length })}
            </span>
            <div className={extras.draftList}>
              {items.map((item, idx) => (
                <div key={item.id} className={extras.draftItem}>
                  <span className={extras.draftItemText}>
                    P{item.page} · #{idx + 1} ({Math.round(item.rect.w * 100)}%×
                    {Math.round(item.rect.h * 100)}
                    %)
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
          <span>{t("sf.pdf.redact.applyBtn")}</span>
        </button>
      </div>
    </aside>
  );
}
