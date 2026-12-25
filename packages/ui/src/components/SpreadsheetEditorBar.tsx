import type React from "react";
import { useEffect, useRef, useState } from "react";
import { FilePlus2, PencilLine, Plus, Redo2, Trash2, Undo2, X } from "lucide-react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import styles from "./OfficeLightweightEditor.module.css";
import { type ExcelSheetNameError, validateExcelSheetName } from "./SpreadsheetEditHelpers.js";

export interface SpreadsheetEditorBarProps {
  compact?: boolean;
  formulaInputRef?: React.RefObject<HTMLInputElement | null>;
  cellRefLabel: string;
  formulaValue: string;
  canCommitCell: boolean;
  canDeleteRow: boolean;
  canUndo: boolean;
  canRedo: boolean;
  unsavedCount: number;
  savedNotice: boolean;
  saveError: string;
  sheetNames: string[];
  currentSheetName: string;
  saving: boolean;
  onChangeFormula: (value: string) => void;
  onCommitFormula: (advance?: "down" | "right" | "none") => void;
  onRevertFormula: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onInsertRow: () => void;
  onDeleteRow: () => void;
  onAddSheet: (name: string) => void;
  onRenameSheet: (newName: string) => void;
  onClearError: () => void;
}

export function SpreadsheetEditorBar({
  compact = false,
  formulaInputRef,
  cellRefLabel,
  formulaValue,
  canCommitCell,
  canDeleteRow,
  canUndo,
  canRedo,
  unsavedCount,
  savedNotice,
  saveError,
  sheetNames,
  currentSheetName,
  saving,
  onChangeFormula,
  onCommitFormula,
  onRevertFormula,
  onUndo,
  onRedo,
  onInsertRow,
  onDeleteRow,
  onAddSheet,
  onRenameSheet,
  onClearError,
}: SpreadsheetEditorBarProps) {
  const { t } = useT();
  const [sheetPromptMode, setSheetPromptMode] = useState<"add" | "rename" | null>(null);
  const [sheetNameDraft, setSheetNameDraft] = useState("");
  const [sheetNameError, setSheetNameError] = useState("");
  const sheetInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!sheetPromptMode) return;
    const frame = requestAnimationFrame(() => {
      sheetInputRef.current?.focus();
      sheetInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [sheetPromptMode]);

  function formatSheetNameError(code: ExcelSheetNameError | undefined): string {
    switch (code) {
      case "empty":
        return t("sf.officeEdit.xlsx.sheetNameEmpty");
      case "too_long":
        return t("sf.officeEdit.xlsx.sheetNameTooLong");
      case "invalid_chars":
        return t("sf.officeEdit.xlsx.sheetNameInvalidChars");
      case "edge_quote":
        return t("sf.officeEdit.xlsx.sheetNameEdgeQuote");
      case "reserved_history":
        return t("sf.officeEdit.xlsx.sheetNameReserved");
      default:
        return t("sf.officeEdit.xlsx.sheetExists");
    }
  }

  function openSheetPrompt(mode: "add" | "rename") {
    setSheetNameError("");
    if (mode === "rename") {
      setSheetNameDraft(currentSheetName);
    } else {
      let idx = sheetNames.length + 1;
      const lowerNames = new Set(sheetNames.map((n) => n.toLowerCase()));
      while (lowerNames.has(`sheet${idx}`)) idx += 1;
      setSheetNameDraft(`Sheet${idx}`);
    }
    setSheetPromptMode(mode);
  }

  function submitSheetPrompt(e?: React.FormEvent) {
    e?.preventDefault();
    const validation = validateExcelSheetName(
      sheetNameDraft,
      sheetNames,
      sheetPromptMode === "rename" ? currentSheetName : undefined
    );
    if (!validation.ok) {
      setSheetNameError(formatSheetNameError(validation.error));
      return;
    }
    if (sheetPromptMode === "add") {
      onAddSheet(validation.cleaned);
    } else if (sheetPromptMode === "rename") {
      if (validation.cleaned !== currentSheetName) onRenameSheet(validation.cleaned);
    }
    setSheetPromptMode(null);
    setSheetNameError("");
  }

  return (
    <>
      <div
        className={`${styles.editSubbar}${compact ? ` ${styles.editSubbarCompact}` : ""}`}
        role="toolbar"
        aria-label={t("sf.officeEdit.xlsx.formulaBarAria")}
      >
        <div className={styles.formulaWrap}>
          <span className={styles.cellRefBadge} title={cellRefLabel}>
            {cellRefLabel || "—"}
          </span>
          <input
            ref={formulaInputRef}
            type="text"
            className={styles.formulaInput}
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

        <div className={styles.editGroup}>
          <button
            type="button"
            className={`${styles.editBtn} ${styles.editBtnIcon}`}
            disabled={!canUndo || saving}
            title={t("sf.officeEdit.undo")}
            aria-label={t("sf.officeEdit.undo")}
            onClick={onUndo}
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            className={`${styles.editBtn} ${styles.editBtnIcon}`}
            disabled={!canRedo || saving}
            title={t("sf.officeEdit.redo")}
            aria-label={t("sf.officeEdit.redo")}
            onClick={onRedo}
          >
            <Redo2 size={13} />
          </button>
        </div>

        <span className={styles.editDivider} aria-hidden="true" />

        <div className={styles.editGroup}>
          <button
            type="button"
            className={styles.editBtn}
            disabled={saving}
            title={t("sf.officeEdit.xlsx.insertRowTitle")}
            onClick={onInsertRow}
          >
            <Plus size={12} />
            <span>{t("sf.officeEdit.xlsx.insertRow")}</span>
          </button>
          <button
            type="button"
            className={`${styles.editBtn} ${styles.editBtnDanger}`}
            disabled={!canDeleteRow || saving}
            title={t("sf.officeEdit.xlsx.deleteRowTitle")}
            onClick={onDeleteRow}
          >
            <Trash2 size={12} />
            <span>{t("sf.officeEdit.xlsx.deleteRow")}</span>
          </button>
          <button
            type="button"
            className={styles.editBtn}
            disabled={saving}
            title={t("sf.officeEdit.xlsx.addSheet")}
            onClick={() => openSheetPrompt("add")}
          >
            <FilePlus2 size={12} />
            <span>{t("sf.officeEdit.xlsx.addSheet")}</span>
          </button>
          <button
            type="button"
            className={styles.editBtn}
            disabled={saving}
            title={t("sf.officeEdit.xlsx.renameSheet")}
            onClick={() => openSheetPrompt("rename")}
          >
            <PencilLine size={12} />
            <span>{t("sf.officeEdit.xlsx.renameSheet")}</span>
          </button>
        </div>

        {saving ? (
          <span className={styles.editStatusBadge}>{t("sf.officeEdit.saving")}</span>
        ) : unsavedCount > 0 ? (
          <span className={styles.editStatusBadge}>
            {t("sf.officeEdit.unsavedCount", { count: unsavedCount })}
          </span>
        ) : savedNotice ? (
          <span className={`${styles.editStatusBadge} ${styles.editStatusSaved}`}>
            {t("sf.officeEdit.saved")}
          </span>
        ) : null}
      </div>

      {sheetPromptMode && (
        <form className={styles.sheetNamePrompt} onSubmit={submitSheetPrompt}>
          <input
            ref={sheetInputRef}
            type="text"
            className={styles.sheetNameInput}
            value={sheetNameDraft}
            maxLength={31}
            placeholder={t("sf.officeEdit.xlsx.sheetNamePlaceholder")}
            aria-label={t("sf.officeEdit.xlsx.sheetNamePlaceholder")}
            onChange={(e) => {
              setSheetNameDraft(e.target.value);
              setSheetNameError("");
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) {
                if (e.key === "Enter") e.preventDefault();
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setSheetPromptMode(null);
              }
            }}
          />
          <button type="submit" className={`${styles.editBtn} ${styles.editBtnPrimary}`}>
            {t("sf.officeEdit.xlsx.confirm")}
          </button>
          <button
            type="button"
            className={`${styles.editBtn} ${styles.editBtnIcon}`}
            title={t("sf.officeEdit.cancel")}
            aria-label={t("sf.officeEdit.cancel")}
            onClick={() => setSheetPromptMode(null)}
          >
            <X size={13} />
          </button>
          {sheetNameError && (
            <span className={styles.editStatusBadge} role="alert">
              {sheetNameError}
            </span>
          )}
        </form>
      )}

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
