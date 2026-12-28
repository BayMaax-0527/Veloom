import type { PdfRegionRect } from "@veloom/shared";
import { Check, Loader2, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";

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
    <section
      className={`vl-pdf-floating-bar${compact || overlay ? " is-compact" : ""}`}
      aria-label={t("sf.pdf.redact.title")}
    >
      <div className="vl-pdf-floating-bar-row">
        <span className="vl-pdf-floating-bar-warn" title={t("sf.pdf.redact.warning")}>
          {items.length > 0
            ? t("sf.pdf.redact.draftCount", { count: items.length })
            : t("sf.pdf.redact.hint")}
        </span>

        <span className="vl-pdf-floating-bar-sep" aria-hidden="true" />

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

        <button
          type="button"
          className="vl-pdf-primary-btn"
          disabled={saving || items.length === 0}
          onClick={() => void onApply(saveAsCopy)}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
          <span>{t("sf.pdf.redact.applyBtn")}</span>
        </button>

        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      {items.length > 0 && (
        <div className="vl-pdf-floating-bar-drafts">
          {items.map((item, idx) => (
            <span key={item.id} className="vl-pdf-floating-draft-chip">
              <span>
                P{item.page} · #{idx + 1} ({Math.round(item.rect.w * 100)}%×
                {Math.round(item.rect.h * 100)}%)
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
