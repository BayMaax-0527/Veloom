import { Plus, Redo2, Trash2, Undo2, X } from "lucide-react";
import type React from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { EditorToolStrip } from "./EditorTools.js";
import styles from "./OfficeLightweightEditor.module.css";

const EXCEL_TOOL_PRIORITY = ["undo", "redo", "insert-row", "delete-row"] as const;

export interface SpreadsheetTopToolsProps {
  canUndo: boolean;
  canRedo: boolean;
  canDeleteRow: boolean;
  saving: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onInsertRow: () => void;
  onDeleteRow: () => void;
}

/**
 * Centered header capsule tools for Excel editing, matching Veloom's unified
 * Markdown EditorToolStrip pattern and auto-folding on compact right-pane viewports.
 */
export function SpreadsheetTopTools({
  canUndo,
  canRedo,
  canDeleteRow,
  saving,
  onUndo,
  onRedo,
  onInsertRow,
  onDeleteRow,
}: SpreadsheetTopToolsProps) {
  const { t } = useT();
  return (
    <EditorToolStrip
      label={t("sf.officeEdit.xlsx.formulaBarAria")}
      priority={EXCEL_TOOL_PRIORITY}
      labeledThreshold={360}
    >
      <button
        type="button"
        data-tool-id="undo"
        className="mde-fmt-btn"
        disabled={!canUndo || saving}
        title={t("sf.officeEdit.undo")}
        aria-label={t("sf.officeEdit.undo")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onUndo}
      >
        <Undo2 size={13} />
      </button>
      <button
        type="button"
        data-tool-id="redo"
        className="mde-fmt-btn"
        disabled={!canRedo || saving}
        title={t("sf.officeEdit.redo")}
        aria-label={t("sf.officeEdit.redo")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onRedo}
      >
        <Redo2 size={13} />
      </button>
      <button
        type="button"
        data-tool-id="insert-row"
        className="mde-fmt-btn vl-fmt-pill"
        disabled={saving}
        title={t("sf.officeEdit.xlsx.insertRowTitle")}
        aria-label={t("sf.officeEdit.xlsx.insertRow")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onInsertRow}
      >
        <Plus size={12} />
        <span>{t("sf.officeEdit.xlsx.insertRow")}</span>
      </button>
      <button
        type="button"
        data-tool-id="delete-row"
        className="mde-fmt-btn vl-fmt-pill vl-fmt-danger"
        disabled={!canDeleteRow || saving}
        title={t("sf.officeEdit.xlsx.deleteRowTitle")}
        aria-label={t("sf.officeEdit.xlsx.deleteRow")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onDeleteRow}
      >
        <Trash2 size={12} />
        <span>{t("sf.officeEdit.xlsx.deleteRow")}</span>
      </button>
    </EditorToolStrip>
  );
}

export interface SpreadsheetFormulaStripProps {
  compact?: boolean;
  formulaInputRef?: React.RefObject<HTMLInputElement | null>;
  cellRefLabel: string;
  formulaValue: string;
  canCommitCell: boolean;
  saving: boolean;
  saveError: string;
  onChangeFormula: (value: string) => void;
  onCommitFormula: (advance?: "down" | "right" | "none") => void;
  onRevertFormula: () => void;
  onClearError: () => void;
}

/**
 * Pure 34px Excel formula strip directly beneath the unified header:
 * contains only [CellRef] fx <input> — zero tool buttons.
 */
export function SpreadsheetFormulaStrip({
  compact = false,
  formulaInputRef,
  cellRefLabel,
  formulaValue,
  canCommitCell,
  saving,
  saveError,
  onChangeFormula,
  onCommitFormula,
  onRevertFormula,
  onClearError,
}: SpreadsheetFormulaStripProps) {
  const { t } = useT();
  return (
    <>
      <div className={`${styles.fxStrip}${compact ? ` ${styles.fxStripCompact}` : ""}`}>
        <span className={styles.fxRefBadge} title={cellRefLabel}>
          {cellRefLabel || "—"}
        </span>
        <span className={styles.fxSymbol} aria-hidden="true">
          fx
        </span>
        <input
          ref={formulaInputRef}
          type="text"
          className={styles.fxInput}
          value={formulaValue}
          disabled={!canCommitCell || saving}
          placeholder={t("sf.officeEdit.xlsx.formulaPlaceholder")}
          aria-label={t("sf.officeEdit.xlsx.formulaBarAria")}
          onChange={(e) => onChangeFormula(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              onCommitFormula("down");
            } else if (e.key === "Escape") {
              e.preventDefault();
              onRevertFormula();
            }
          }}
          onBlur={() => {
            if (canCommitCell) onCommitFormula("none");
          }}
        />
      </div>

      {saveError && (
        <div className={styles.editErrorBanner} role="alert">
          <span>{saveError}</span>
          <button
            type="button"
            className="icon-btn-sm"
            aria-label={t("sf.officeEdit.cancel")}
            onClick={onClearError}
          >
            <X size={13} />
          </button>
        </div>
      )}
    </>
  );
}
