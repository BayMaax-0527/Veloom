import type React from "react";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  FilePlus2,
  FileOutput,
  Highlighter,
  Loader2,
  MessageSquare,
  RotateCcw,
  RotateCw,
  Trash2,
  X,
} from "lucide-react";
import type { PdfAnnotationItem, PdfFormFieldItem } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import { Select } from "../primitives/Select.js";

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
   2. Page Organizer Panel (Reorder, Rotate, Delete, Extract, Merge)
   ========================================================================= */

interface DraftPageItem {
  origPage: number;
  rotation: number;
}

interface PdfPageOrganizerPanelProps {
  numPages: number;
  currentPage: number;
  saving: boolean;
  reloadNonce?: number;
  onJumpPage: (page: number) => void;
  onApply: (opts: {
    order: number[];
    deletePages: number[];
    rotations: Record<string, number>;
  }) => Promise<boolean>;
  onExtract: (pages: number[]) => Promise<boolean>;
  onMerge: () => Promise<boolean>;
  onClose: () => void;
}

export function PdfPageOrganizerPanel({
  numPages,
  currentPage,
  saving,
  reloadNonce = 0,
  onJumpPage,
  onApply,
  onExtract,
  onMerge,
  onClose,
}: PdfPageOrganizerPanelProps) {
  const { t } = useT();
  const [draft, setDraft] = useState<DraftPageItem[]>(() =>
    Array.from({ length: numPages }, (_, i) => ({ origPage: i + 1, rotation: 0 }))
  );
  const [selectedSet, setSelectedSet] = useState<Set<number>>(new Set());

  useEffect(() => {
    setDraft(Array.from({ length: numPages }, (_, i) => ({ origPage: i + 1, rotation: 0 })));
    setSelectedSet(new Set());
  }, [numPages, reloadNonce]);

  const hasChanges = useMemo(() => {
    if (draft.length !== numPages) return true;
    return draft.some((item, idx) => item.origPage !== idx + 1 || item.rotation !== 0);
  }, [draft, numPages]);

  function movePage(idx: number, delta: -1 | 1) {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= draft.length) return;
    setDraft((prev) => {
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      if (moved) next.splice(nextIdx, 0, moved);
      return next;
    });
  }

  function rotatePage(idx: number) {
    setDraft((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, rotation: (item.rotation + 90) % 360 } : item))
    );
  }

  function removePage(origPage: number) {
    if (draft.length <= 1) return;
    setDraft((prev) => prev.filter((item) => item.origPage !== origPage));
    setSelectedSet((prev) => {
      const next = new Set(prev);
      next.delete(origPage);
      return next;
    });
  }

  function toggleSelect(origPage: number) {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(origPage)) next.delete(origPage);
      else next.add(origPage);
      return next;
    });
  }

  async function handleApply() {
    const keptSet = new Set(draft.map((d) => d.origPage));
    const deletePages: number[] = [];
    for (let p = 1; p <= numPages; p += 1) {
      if (!keptSet.has(p)) deletePages.push(p);
    }
    const rotations: Record<string, number> = {};
    for (const item of draft) {
      if (item.rotation !== 0) rotations[String(item.origPage)] = item.rotation;
    }
    const nextPageCount = draft.length;
    const ok = await onApply({
      order: draft.map((d) => d.origPage),
      deletePages,
      rotations,
    });
    if (ok) {
      setDraft(Array.from({ length: nextPageCount }, (_, i) => ({ origPage: i + 1, rotation: 0 })));
      setSelectedSet(new Set());
    }
  }

  const selectedOrigPages = draft.map((d) => d.origPage).filter((p) => selectedSet.has(p));

  return (
    <section className="vl-pdf-panel" aria-label={t("sf.pdf.orgTitle")}>
      <div className="vl-pdf-panel-head">
        <strong className="vl-pdf-panel-title">{t("sf.pdf.orgTitle")}</strong>
        <div className="vl-pdf-panel-head-actions">
          <button
            type="button"
            className="vl-pdf-chip-btn"
            disabled={saving || selectedOrigPages.length === 0}
            onClick={() => void onExtract(selectedOrigPages)}
          >
            <FileOutput size={12} />
            <span>{t("sf.pdf.orgExtractBtn", { count: selectedOrigPages.length })}</span>
          </button>
          <button type="button" className="vl-pdf-chip-btn" disabled={saving} onClick={() => void onMerge()}>
            <FilePlus2 size={12} />
            <span>{t("sf.pdf.orgMergeBtn")}</span>
          </button>
          {hasChanges && (
            <button
              type="button"
              className="vl-pdf-chip-btn"
              disabled={saving}
              onClick={() =>
                setDraft(Array.from({ length: numPages }, (_, i) => ({ origPage: i + 1, rotation: 0 })))
              }
            >
              <RotateCcw size={12} />
              <span>{t("sf.pdf.orgResetBtn")}</span>
            </button>
          )}
          <button
            type="button"
            className="vl-pdf-primary-btn"
            disabled={saving || !hasChanges}
            onClick={() => void handleApply()}
          >
            {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
            <span>{t("sf.pdf.orgApplyBtn")}</span>
          </button>
          <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
            <X size={13} />
          </button>
        </div>
      </div>

      <div className="vl-pdf-page-strip">
        {draft.map((item, idx) => {
          const isCurrent = item.origPage === currentPage;
          const isChecked = selectedSet.has(item.origPage);
          return (
            <div
              key={item.origPage}
              className={`vl-pdf-page-card${isCurrent ? " is-current" : ""}${isChecked ? " is-checked" : ""}`}
            >
              <div className="vl-pdf-page-card-top">
                <input
                  type="checkbox"
                  className="vl-pdf-checkbox"
                  checked={isChecked}
                  aria-label={t("sf.pdf.orgSelectExtract")}
                  onChange={() => toggleSelect(item.origPage)}
                />
                <button
                  type="button"
                  className="vl-pdf-page-card-jump"
                  onClick={() => onJumpPage(item.origPage)}
                >
                  <span>{t("sf.pdf.orgPageLabel", { page: item.origPage })}</span>
                  {item.rotation !== 0 && <span className="vl-pdf-rot-badge">+{item.rotation}°</span>}
                </button>
              </div>
              <div className="vl-pdf-page-card-ops">
                <button
                  type="button"
                  className="icon-btn-sm"
                  disabled={saving || idx === 0}
                  title={t("sf.pdf.orgMoveLeft")}
                  aria-label={t("sf.pdf.orgMoveLeft")}
                  onClick={() => movePage(idx, -1)}
                >
                  <ArrowLeft size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn-sm"
                  disabled={saving || idx === draft.length - 1}
                  title={t("sf.pdf.orgMoveRight")}
                  aria-label={t("sf.pdf.orgMoveRight")}
                  onClick={() => movePage(idx, 1)}
                >
                  <ArrowRight size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn-sm"
                  disabled={saving}
                  title={t("sf.pdf.orgRotateCw")}
                  aria-label={t("sf.pdf.orgRotateCw")}
                  onClick={() => rotatePage(idx)}
                >
                  <RotateCw size={12} />
                </button>
                <button
                  type="button"
                  className="icon-btn-sm"
                  disabled={saving || draft.length <= 1}
                  title={t("sf.pdf.orgDeletePage")}
                  aria-label={t("sf.pdf.orgDeletePage")}
                  onClick={() => removePage(item.origPage)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/* =========================================================================
   3. AcroForm Fields Panel
   ========================================================================= */

interface PdfFormFieldsPanelProps {
  fields: PdfFormFieldItem[];
  saving: boolean;
  onSave: (
    values: Record<string, string | boolean | string[]>,
    flatten: boolean,
    saveAsCopy: boolean
  ) => Promise<boolean>;
  onClose: () => void;
}

export function PdfFormFieldsPanel({ fields, saving, onSave, onClose }: PdfFormFieldsPanelProps) {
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
    <section className="vl-pdf-panel" aria-label={t("sf.pdf.formTitle")}>
      <div className="vl-pdf-panel-head">
        <strong className="vl-pdf-panel-title">{t("sf.pdf.formTitle")}</strong>
        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      {editableFields.length === 0 ? (
        <div className="vl-pdf-panel-empty">{t("sf.pdf.formEmpty")}</div>
      ) : (
        <>
          <div className="vl-pdf-form-grid">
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

          <div className="vl-pdf-panel-footer">
            <div className="vl-pdf-panel-toggles">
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
    </section>
  );
}

/* =========================================================================
   4. Watermark / Header / Footer / Page Numbers Panel
   ========================================================================= */

interface PdfWatermarkPanelProps {
  saving: boolean;
  onApply: (opts: {
    watermark: string;
    header: string;
    footer: string;
    pageNumbers: boolean;
    saveAsCopy: boolean;
  }) => Promise<boolean>;
  onClose: () => void;
}

export function PdfWatermarkPanel({ saving, onApply, onClose }: PdfWatermarkPanelProps) {
  const { t } = useT();
  const [watermark, setWatermark] = useState("");
  const [header, setHeader] = useState("");
  const [footer, setFooter] = useState("");
  const [pageNumbers, setPageNumbers] = useState(true);
  const [saveAsCopy, setSaveAsCopy] = useState(false);

  return (
    <section className="vl-pdf-panel" aria-label={t("sf.pdf.wmTitle")}>
      <div className="vl-pdf-panel-head">
        <strong className="vl-pdf-panel-title">{t("sf.pdf.wmTitle")}</strong>
        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      <div className="vl-pdf-form-grid">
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

      <div className="vl-pdf-panel-footer">
        <div className="vl-pdf-panel-toggles">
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
    </section>
  );
}
