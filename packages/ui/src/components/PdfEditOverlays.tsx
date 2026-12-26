import type { PdfAnnotationItem, PdfFormFieldItem } from "@veloom/shared";
import { Check, Highlighter, Loader2, MessageSquare, Trash2, X } from "lucide-react";
import type React from "react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Select } from "../primitives/Select.js";

export { PdfPageThumbRail as PdfPageOrganizerPanel } from "./PdfPageThumbRail.js";

/* =========================================================================
   1. Canvas Annotation Layer (visible in both Read & Edit modes)
   ========================================================================= */

interface PdfAnnotationLayerProps {
  annotations: PdfAnnotationItem[];
  pageNumber: number;
  editMode: boolean;
  saving: boolean;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onDelete: (item: PdfAnnotationItem) => void;
}

export function PdfAnnotationLayer({
  annotations,
  pageNumber,
  editMode,
  saving,
  selectedId,
  onSelect,
  onDelete,
}: PdfAnnotationLayerProps) {
  const { t } = useT();
  const pageAnnotations = useMemo(
    () => annotations.filter((item) => item.page === pageNumber),
    [annotations, pageNumber]
  );
  const selected = pageAnnotations.find((item) => item.id === selectedId) ?? null;

  if (pageAnnotations.length === 0) return null;

  return (
    <>
      {pageAnnotations.map((item) => {
        const isSelected = item.id === selectedId;
        const stopDrag = (e: React.MouseEvent) => e.stopPropagation();
        if (item.kind === "note") {
          const isWide = item.rect.w > 0.06 || item.rect.h > 0.06;
          return (
            <div
              key={item.id}
              className={`vl-pdf-annot-note-wrap${isWide ? " is-region" : ""}${isSelected ? " is-selected" : ""}`}
              style={{
                left: `${item.rect.x * 100}%`,
                top: `${item.rect.y * 100}%`,
                width: `${item.rect.w * 100}%`,
                height: `${item.rect.h * 100}%`,
              }}
              onMouseDown={stopDrag}
            >
              <button
                type="button"
                className={`vl-pdf-annot-pin${isSelected ? " is-selected" : ""}`}
                title={item.contents || t("sf.pdf.annotNoteLabel")}
                aria-label={t("sf.pdf.annotNoteLabel")}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect(isSelected ? null : item.id);
                }}
              >
                <MessageSquare size={11} />
              </button>
            </div>
          );
        }

        return (
          <button
            key={item.id}
            type="button"
            className={`vl-pdf-annot-highlight${isSelected ? " is-selected" : ""}`}
            style={{
              left: `${item.rect.x * 100}%`,
              top: `${item.rect.y * 100}%`,
              width: `${item.rect.w * 100}%`,
              height: `${item.rect.h * 100}%`,
            }}
            title={item.contents || t("sf.pdf.annotHighlightLabel")}
            aria-label={t("sf.pdf.annotHighlightLabel")}
            onMouseDown={stopDrag}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(isSelected ? null : item.id);
            }}
          />
        );
      })}

      {selected && (
        <div
          className="vl-pdf-annot-popover"
          role="region"
          aria-label={selected.kind === "note" ? t("sf.pdf.annotNoteLabel") : t("sf.pdf.annotHighlightLabel")}
          style={{
            left: `${Math.min(62, Math.max(4, selected.rect.x * 100))}%`,
            top: `${Math.min(76, (selected.rect.y + selected.rect.h) * 100 + 1.5)}%`,
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="vl-pdf-annot-popover-head">
            <span className="vl-pdf-annot-popover-kind">
              {selected.kind === "note" ? <MessageSquare size={12} /> : <Highlighter size={12} />}
              <span>
                {selected.kind === "note" ? t("sf.pdf.annotNoteLabel") : t("sf.pdf.annotHighlightLabel")}
              </span>
              {selected.author ? <span className="vl-pdf-annot-author">· {selected.author}</span> : null}
            </span>
            <button
              type="button"
              className="icon-btn-sm"
              aria-label={t("sf.pdf.cancelBtn")}
              onClick={() => onSelect(null)}
            >
              <X size={12} />
            </button>
          </div>
          <p className="vl-pdf-annot-popover-body">{selected.contents || t("sf.pdf.annotNoContents")}</p>
          {editMode && (
            <div className="vl-pdf-annot-popover-actions">
              <button
                type="button"
                className="vl-pdf-annot-del-btn"
                disabled={saving}
                onClick={() => onDelete(selected)}
              >
                <Trash2 size={12} />
                <span>{t("sf.pdf.deleteAnnotBtn")}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

/* =========================================================================
   2. Right-Side AcroForm Inspector Drawer
   ========================================================================= */

interface PdfFormFieldsPanelProps {
  compact?: boolean;
  fields: PdfFormFieldItem[];
  saving: boolean;
  onSave: (
    values: Record<string, string | boolean | string[]>,
    flatten: boolean,
    saveAsCopy: boolean
  ) => Promise<boolean>;
  onClose: () => void;
}

export function PdfFormFieldsPanel({
  compact = false,
  fields,
  saving,
  onSave,
  onClose,
}: PdfFormFieldsPanelProps) {
  const { t } = useT();
  const [values, setValues] = useState<Record<string, string | boolean | string[]>>({});
  const [flatten, setFlatten] = useState(false);
  const [saveAsCopy, setSaveAsCopy] = useState(false);

  useEffect(() => {
    const initial: Record<string, string | boolean | string[]> = {};
    for (const f of fields) {
      if (f.type === "checkbox") initial[f.name] = Boolean(f.value);
      else if (f.type === "optionList") {
        initial[f.name] = Array.isArray(f.value) ? f.value.map(String) : f.value ? [String(f.value)] : [];
      } else if (f.type === "dropdown") {
        initial[f.name] = Array.isArray(f.value) ? (f.value[0] ?? "") : String(f.value ?? "");
      } else if (f.type === "text" || f.type === "radio") {
        initial[f.name] = String(f.value ?? "");
      }
    }
    setValues(initial);
  }, [fields]);

  const editableFields = fields.filter((f) => f.type !== "other");

  return (
    <aside className={`vl-pdf-inspector${compact ? " is-compact" : ""}`} aria-label={t("sf.pdf.formTitle")}>
      <div className="vl-pdf-inspector-head">
        <strong className="vl-pdf-inspector-title">{t("sf.pdf.formTitle")}</strong>
        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      {editableFields.length === 0 ? (
        <div className="vl-pdf-inspector-empty">{t("sf.pdf.formEmpty")}</div>
      ) : (
        <>
          <div className="vl-pdf-inspector-body">
            {editableFields.map((f, idx) => {
              const fieldId = `vl-pdf-form-${idx}`;
              return (
                <div key={f.name} className="vl-pdf-form-field">
                  <label htmlFor={fieldId} className="vl-pdf-form-label">
                    {f.name}
                  </label>
                  {f.type === "checkbox" ? (
                    <span className="vl-pdf-form-check-row">
                      <input
                        id={fieldId}
                        type="checkbox"
                        className="vl-pdf-checkbox"
                        checked={Boolean(values[f.name])}
                        onChange={(e) => setValues((prev) => ({ ...prev, [f.name]: e.target.checked }))}
                      />
                      <span className="vl-pdf-form-check-val">{values[f.name] ? "✓" : "—"}</span>
                    </span>
                  ) : f.type === "optionList" && f.options && f.options.length > 0 ? (
                    <select
                      id={fieldId}
                      multiple
                      size={Math.min(5, Math.max(2, f.options.length))}
                      className="vl-pdf-field-input"
                      style={{ height: "auto", padding: "var(--vl-space-1) var(--vl-space-2)" }}
                      value={
                        Array.isArray(values[f.name])
                          ? (values[f.name] as string[])
                          : values[f.name]
                            ? [String(values[f.name])]
                            : []
                      }
                      onChange={(e) => {
                        const selectedOptions = Array.from(
                          e.currentTarget.selectedOptions,
                          (opt) => opt.value
                        );
                        setValues((prev) => ({ ...prev, [f.name]: selectedOptions }));
                      }}
                    >
                      {f.options.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  ) : (f.type === "dropdown" || f.type === "radio") && f.options && f.options.length > 0 ? (
                    <Select
                      id={fieldId}
                      size="sm"
                      fullWidth
                      value={String(values[f.name] ?? "")}
                      onChange={(e) => setValues((prev) => ({ ...prev, [f.name]: e.target.value }))}
                    >
                      <option value="">—</option>
                      {f.options.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <input
                      id={fieldId}
                      type="text"
                      className="vl-pdf-field-input"
                      value={String(values[f.name] ?? "")}
                      onChange={(e) => setValues((prev) => ({ ...prev, [f.name]: e.target.value }))}
                    />
                  )}
                </div>
              );
            })}
          </div>

          <div className="vl-pdf-inspector-footer">
            <div className="vl-pdf-inspector-toggles">
              <label className="vl-pdf-check-label">
                <input
                  type="checkbox"
                  className="vl-pdf-checkbox"
                  checked={flatten}
                  onChange={(e) => setFlatten(e.target.checked)}
                />
                <span>{t("sf.pdf.formFlatten")}</span>
              </label>
              <label className="vl-pdf-check-label">
                <input
                  type="checkbox"
                  className="vl-pdf-checkbox"
                  checked={saveAsCopy}
                  onChange={(e) => setSaveAsCopy(e.target.checked)}
                />
                <span>{t("sf.pdf.saveAsCopy")}</span>
              </label>
            </div>
            <button
              type="button"
              className="vl-pdf-primary-btn"
              disabled={saving}
              onClick={() => void onSave(values, flatten, saveAsCopy)}
            >
              {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
              <span>{t("sf.pdf.formSaveBtn")}</span>
            </button>
          </div>
        </>
      )}
    </aside>
  );
}

/* =========================================================================
   3. Right-Side Watermark / Header / Footer Inspector + Live Canvas Overlay
   ========================================================================= */

export interface PdfWatermarkLivePreview {
  watermark: string;
  header: string;
  footer: string;
  pageNumbers: boolean;
}

interface PdfWatermarkPanelProps {
  compact?: boolean;
  saving: boolean;
  onPreviewChange?: (preview: PdfWatermarkLivePreview | null) => void;
  onApply: (opts: {
    watermark: string;
    header: string;
    footer: string;
    pageNumbers: boolean;
    saveAsCopy: boolean;
  }) => Promise<boolean>;
  onClose: () => void;
}

export function PdfWatermarkPanel({
  compact = false,
  saving,
  onPreviewChange,
  onApply,
  onClose,
}: PdfWatermarkPanelProps) {
  const { t } = useT();
  const [watermark, setWatermark] = useState("");
  const [header, setHeader] = useState("");
  const [footer, setFooter] = useState("");
  const [pageNumbers, setPageNumbers] = useState(true);
  const [saveAsCopy, setSaveAsCopy] = useState(false);

  useEffect(() => {
    onPreviewChange?.({ watermark, header, footer, pageNumbers });
  }, [watermark, header, footer, pageNumbers, onPreviewChange]);

  useEffect(() => {
    return () => {
      onPreviewChange?.(null);
    };
  }, [onPreviewChange]);

  return (
    <aside className={`vl-pdf-inspector${compact ? " is-compact" : ""}`} aria-label={t("sf.pdf.wmTitle")}>
      <div className="vl-pdf-inspector-head">
        <strong className="vl-pdf-inspector-title">{t("sf.pdf.wmTitle")}</strong>
        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      <div className="vl-pdf-inspector-body">
        <p className="vl-pdf-inspector-hint">{t("sf.pdf.wmLivePreviewHint")}</p>
        <label className="vl-pdf-form-field">
          <span className="vl-pdf-form-label">{t("sf.pdf.wmWatermarkLabel")}</span>
          <input
            type="text"
            className="vl-pdf-field-input"
            placeholder={t("sf.pdf.wmWatermarkPlaceholder")}
            value={watermark}
            onChange={(e) => setWatermark(e.target.value)}
          />
        </label>
        <label className="vl-pdf-form-field">
          <span className="vl-pdf-form-label">{t("sf.pdf.wmHeaderLabel")}</span>
          <input
            type="text"
            className="vl-pdf-field-input"
            placeholder={t("sf.pdf.wmHeaderPlaceholder")}
            value={header}
            onChange={(e) => setHeader(e.target.value)}
          />
        </label>
        <label className="vl-pdf-form-field">
          <span className="vl-pdf-form-label">{t("sf.pdf.wmFooterLabel")}</span>
          <input
            type="text"
            className="vl-pdf-field-input"
            placeholder={t("sf.pdf.wmFooterPlaceholder")}
            value={footer}
            onChange={(e) => setFooter(e.target.value)}
          />
        </label>
      </div>

      <div className="vl-pdf-inspector-footer">
        <div className="vl-pdf-inspector-toggles">
          <label className="vl-pdf-check-label">
            <input
              type="checkbox"
              className="vl-pdf-checkbox"
              checked={pageNumbers}
              onChange={(e) => setPageNumbers(e.target.checked)}
            />
            <span>{t("sf.pdf.wmPageNumbers")}</span>
          </label>
          <label className="vl-pdf-check-label">
            <input
              type="checkbox"
              className="vl-pdf-checkbox"
              checked={saveAsCopy}
              onChange={(e) => setSaveAsCopy(e.target.checked)}
            />
            <span>{t("sf.pdf.saveAsCopy")}</span>
          </label>
        </div>
        <button
          type="button"
          className="vl-pdf-primary-btn"
          disabled={saving}
          onClick={() =>
            void onApply({ watermark, header, footer, pageNumbers, saveAsCopy }).then((ok) => {
              if (ok) onClose();
            })
          }
        >
          {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
          <span>{t("sf.pdf.wmApplyBtn")}</span>
        </button>
      </div>
    </aside>
  );
}

export function PdfWatermarkOverlay({
  preview,
  pageNumber,
  totalPages,
}: {
  preview: PdfWatermarkLivePreview;
  pageNumber: number;
  totalPages: number;
}) {
  const wm = preview.watermark.trim();
  const hd = preview.header.trim();
  const ft = preview.footer.trim();
  if (!wm && !hd && !ft && !preview.pageNumbers) return null;

  return (
    <div className="vl-pdf-wm-preview" aria-hidden="true">
      {hd && <div className="vl-pdf-wm-header">{hd}</div>}
      {wm && <div className="vl-pdf-wm-diagonal">{wm}</div>}
      {(ft || preview.pageNumbers) && (
        <div className="vl-pdf-wm-footer">
          <span>{ft}</span>
          {preview.pageNumbers && (
            <span>
              {pageNumber} / {totalPages || "—"}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
