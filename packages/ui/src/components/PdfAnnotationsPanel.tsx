import type { PdfAnnotationItem } from "@veloom/shared";
import { Highlighter, MessageSquare, Trash2, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";

export interface PdfAnnotationsPanelProps {
  compact?: boolean;
  overlay?: boolean;
  annotations: PdfAnnotationItem[];
  selectedId: string | null;
  saving: boolean;
  onJumpSelect: (item: PdfAnnotationItem) => void;
  onDelete: (item: PdfAnnotationItem) => void;
  onClose: () => void;
}

/**
 * Right-side PDF annotations review list inspector.
 * Allows scanning all highlights & notes across pages, jumping directly to
 * any annotation, and deleting obsolete items without hunting page-by-page.
 */
export function PdfAnnotationsPanel({
  compact = false,
  overlay = false,
  annotations,
  selectedId,
  saving,
  onJumpSelect,
  onDelete,
  onClose,
}: PdfAnnotationsPanelProps) {
  const { t } = useT();
  const useOverlay = compact || overlay;

  return (
    <section
      className={`vl-pdf-inspector${useOverlay ? " is-compact" : ""}`}
      aria-label={t("sf.pdf.annotationsListTitle")}
    >
      <div className="vl-pdf-inspector-head">
        <strong className="vl-pdf-inspector-title">
          {t("sf.pdf.annotationsListTitle")} ({annotations.length})
        </strong>
        <button type="button" className="icon-btn-sm" aria-label={t("sf.pdf.cancelBtn")} onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      {annotations.length === 0 ? (
        <div className="vl-pdf-inspector-empty">{t("sf.pdf.annotationsEmpty")}</div>
      ) : (
        <div className="vl-pdf-inspector-body">
          {annotations.map((item) => {
            const isActive = item.id === selectedId;
            return (
              <div
                key={item.id}
                role="button"
                tabIndex={0}
                className={`vl-pdf-annot-list-card${isActive ? " is-active" : ""}`}
                onClick={() => onJumpSelect(item)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onJumpSelect(item);
                  }
                }}
              >
                <div className="vl-pdf-annot-list-head">
                  <span className="vl-pdf-annot-list-meta">
                    {item.kind === "note" ? <MessageSquare size={12} /> : <Highlighter size={12} />}
                    <span>{t("sf.pdf.pageTag", { page: item.page })}</span>
                    {item.author ? <span className="vl-pdf-annot-author">· {item.author}</span> : null}
                  </span>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    disabled={saving}
                    title={t("sf.pdf.deleteAnnotBtn")}
                    aria-label={t("sf.pdf.deleteAnnotBtn")}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete(item);
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                <p className="vl-pdf-annot-list-body">{item.contents || t("sf.pdf.annotNoContents")}</p>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
