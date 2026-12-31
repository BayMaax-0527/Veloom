import { ChevronLeft, ChevronRight, FileSpreadsheet, PencilLine, Plus, Sparkles, X } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import type { SpreadsheetPreviewData } from "@veloom/shared";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";
import { FloatingSelectionBar } from "./FloatingSelectionBar.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { buildSpreadsheetDocScope, type PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";
import { type ExcelSheetNameError, validateExcelSheetName } from "./SpreadsheetEditHelpers.js";

export interface SpreadsheetFloatingSelectionProps {
  sheetScrollRef: React.RefObject<HTMLDivElement | null>;
  gridRef: React.RefObject<HTMLTableElement | null>;
  sheetIdx: number;
  relativePath: string;
  resolvedAskLabel: string;
  editMode?: boolean;
  saving?: boolean;
  selection: {
    r1: number;
    r2: number;
    c1: number;
    c2: number;
    range: string;
    sourceRange?: string;
    selectedRows?: number[];
    previewText: string;
  };
  onEditCell?: () => void;
  onInsertRow?: () => void;
  onAskAiForRange: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
  onClearSelection: () => void;
}

export function SpreadsheetFloatingSelection({
  sheetScrollRef,
  gridRef,
  sheetIdx,
  relativePath,
  resolvedAskLabel,
  editMode = false,
  saving = false,
  selection,
  onEditCell,
  onInsertRow,
  onAskAiForRange,
  onAskAiScoped,
  onClearSelection,
}: SpreadsheetFloatingSelectionProps) {
  const { t } = useT();
  return (
    <FloatingSelectionBar
      boundaryRef={sheetScrollRef}
      repositionKey={`${sheetIdx}:${selection.range}:${editMode ? 1 : 0}`}
      ariaLabel={t("cm.quote.toolbarAria")}
      getAnchor={() => {
        const table = gridRef.current;
        if (!table) return null;
        const c1 = table.querySelector<HTMLElement>(
          `td[data-disp-row="${selection.r1}"][data-col="${selection.c1}"]`
        );
        const c2 = table.querySelector<HTMLElement>(
          `td[data-disp-row="${selection.r2}"][data-col="${selection.c2}"]`
        );
        const r1 = c1?.getBoundingClientRect();
        const r2 = c2?.getBoundingClientRect() ?? r1;
        if (!r1 || !r2) return null;
        return {
          top: Math.min(r1.top, r2.top),
          bottom: Math.max(r1.bottom, r2.bottom),
          left: Math.min(r1.left, r2.left),
          right: Math.max(r1.right, r2.right),
        };
      }}
    >
      <span className="vl-doc-selection-float-label" title={selection.range}>
        {selection.range}
      </span>
      <span className="vl-doc-selection-float-sep" aria-hidden="true" />
      <div className="vl-doc-selection-float-actions">
        {editMode && onEditCell && (
          <button type="button" className={editStyles.floatQuickBtn} disabled={saving} onClick={onEditCell}>
            <PencilLine size={12} />
            <span>{t("sf.officeEdit.xlsx.editCell")}</span>
          </button>
        )}
        {editMode && onInsertRow && (
          <button type="button" className={editStyles.floatQuickBtn} disabled={saving} onClick={onInsertRow}>
            <Plus size={12} />
            <span>{t("sf.officeEdit.xlsx.insertRow")}</span>
          </button>
        )}
        <button
          type="button"
          className="btn-primary mm-tool-btn"
          onClick={() => {
            if (onAskAiScoped) {
              onAskAiScoped(
                buildSpreadsheetDocScope(
                  selection.sourceRange ?? selection.range,
                  selection.previewText,
                  selection.selectedRows
                )
              );
              return;
            }
            onAskAiForRange(
              t("cm.sheet.askRangePrompt", {
                path: relativePath,
                range: selection.range,
                preview: selection.previewText.slice(0, 2000),
              })
            );
          }}
        >
          <Sparkles size={12} />
          <span>{resolvedAskLabel}</span>
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          onClick={onClearSelection}
          title={t("cm.sheet.clearSelection")}
          aria-label={t("cm.sheet.clearSelection")}
        >
          <X size={13} />
        </button>
      </div>
    </FloatingSelectionBar>
  );
}

export interface SpreadsheetFooterProps {
  sheets: SpreadsheetPreviewData["sheets"];
  sheet: SpreadsheetPreviewData["sheets"][number];
  sheetIdx: number;
  rowOffset: number;
  columnOffset: number;
  filterText: string;
  matchedBodyRows: number;
  totalBodyRows: number;
  editMode: boolean;
  supportsSheets?: boolean;
  saving?: boolean;
  pagingBusy: boolean;
  pagingError: string;
  onSelectSheet: (idx: number) => void;
  onAddSheet?: (name: string) => void;
  onRenameSheet?: (newName: string) => void;
  onDeleteSheet?: (name: string) => void;
  onLoadWindow?: (sheetName: string, centerRow: number, centerColumn: number) => void;
}

export function SpreadsheetFooter({
  sheets,
  sheet,
  sheetIdx,
  rowOffset,
  columnOffset,
  filterText,
  matchedBodyRows,
  totalBodyRows,
  editMode,
  supportsSheets = true,
  saving = false,
  pagingBusy,
  pagingError,
  onSelectSheet,
  onAddSheet,
  onRenameSheet,
  onDeleteSheet,
  onLoadWindow,
}: SpreadsheetFooterProps) {
  const { t } = useT();
  const [sheetPrompt, setSheetPrompt] = useState<{ mode: "add" | "rename"; targetIdx?: number } | null>(null);
  const [sheetDraft, setSheetDraft] = useState("");
  const [sheetError, setSheetError] = useState("");
  const sheetInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editMode) {
      setSheetPrompt(null);
      setSheetError("");
    }
  }, [editMode]);

  useEffect(() => {
    if (!sheetPrompt) return;
    const frame = requestAnimationFrame(() => {
      sheetInputRef.current?.focus();
      sheetInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [sheetPrompt]);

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

  function openAddSheet() {
    if (saving || !onAddSheet) return;
    const lowerNames = new Set(sheets.map((s) => s.name.toLowerCase()));
    let idx = sheets.length + 1;
    while (lowerNames.has(`sheet${idx}`)) idx += 1;
    setSheetDraft(`Sheet${idx}`);
    setSheetError("");
    setSheetPrompt({ mode: "add" });
  }

  function openRenameSheet(idx: number) {
    if (!editMode || saving || !onRenameSheet) return;
    if (idx !== sheetIdx) onSelectSheet(idx);
    setSheetDraft(sheets[idx]?.name ?? sheet.name);
    setSheetError("");
    setSheetPrompt({ mode: "rename", targetIdx: idx });
  }

  function submitSheetPrompt(e?: React.FormEvent) {
    e?.preventDefault();
    if (!sheetPrompt) return;
    const allNames = sheets.map((s) => s.name);
    const currentTargetName =
      sheetPrompt.mode === "rename"
        ? (sheets[sheetPrompt.targetIdx ?? sheetIdx]?.name ?? sheet.name)
        : undefined;
    const validation = validateExcelSheetName(sheetDraft, allNames, currentTargetName);
    if (!validation.ok) {
      setSheetError(formatSheetNameError(validation.error));
      return;
    }
    if (sheetPrompt.mode === "add") {
      onAddSheet?.(validation.cleaned);
    } else if (validation.cleaned !== currentTargetName) {
      onRenameSheet?.(validation.cleaned);
    }
    setSheetPrompt(null);
    setSheetError("");
  }

  const showTabBar = supportsSheets && (sheets.length > 1 || editMode);

  return (
    <footer className="sheet-footer">
      {showTabBar ? (
        <div className="sheet-tabs" role="tablist" aria-label={t("cm.sheet.tabsAria")}>
          {sheets.map((s, idx) => {
            const isRenaming = sheetPrompt?.mode === "rename" && sheetPrompt.targetIdx === idx;
            if (isRenaming) {
              return (
                <form
                  key={`rename-${s.name}`}
                  className={editStyles.sheetInlineNameForm}
                  onSubmit={submitSheetPrompt}
                >
                  <input
                    ref={sheetInputRef}
                    type="text"
                    className={editStyles.sheetInlineNameInput}
                    value={sheetDraft}
                    maxLength={31}
                    placeholder={t("sf.officeEdit.xlsx.sheetNamePlaceholder")}
                    aria-label={t("sf.officeEdit.xlsx.renameSheet")}
                    onChange={(e) => {
                      setSheetDraft(e.target.value);
                      setSheetError("");
                    }}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) {
                        if (e.key === "Enter") e.preventDefault();
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setSheetPrompt(null);
                        setSheetError("");
                      }
                    }}
                    onBlur={() => {
                      if (!sheetError) submitSheetPrompt();
                    }}
                  />
                </form>
              );
            }
            return (
              <button
                type="button"
                role="tab"
                aria-selected={idx === sheetIdx}
                key={s.name}
                className={`sheet-tab ${idx === sheetIdx ? "active" : ""}`}
                title={editMode ? t("sf.officeEdit.xlsx.renameSheetHint") : s.name}
                onClick={() => {
                  if (sheetPrompt) {
                    setSheetPrompt(null);
                    setSheetError("");
                  }
                  onSelectSheet(idx);
                }}
                onDoubleClick={() => openRenameSheet(idx)}
              >
                <span>{s.name}</span>
                {editMode && supportsSheets && sheets.length > 1 && onDeleteSheet && (
                  <span
                    role="button"
                    tabIndex={0}
                    className={editStyles.sheetTabDeleteBtn}
                    title={t("sf.officeEdit.xlsx.deleteSheet")}
                    aria-label={t("sf.officeEdit.xlsx.deleteSheetNamed", { name: s.name })}
                    onClick={(e) => {
                      e.stopPropagation();
                      void confirmAction({
                        title: t("sf.officeEdit.xlsx.deleteSheetTitle"),
                        description: t("sf.officeEdit.xlsx.deleteSheetConfirm", { name: s.name }),
                        confirmLabel: t("sf.officeEdit.xlsx.deleteSheet"),
                        cancelLabel: t("sf.officeEdit.keepEditing"),
                        tone: "danger",
                      }).then((ok) => {
                        if (ok) onDeleteSheet(s.name);
                      });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        void confirmAction({
                          title: t("sf.officeEdit.xlsx.deleteSheetTitle"),
                          description: t("sf.officeEdit.xlsx.deleteSheetConfirm", { name: s.name }),
                          confirmLabel: t("sf.officeEdit.xlsx.deleteSheet"),
                          cancelLabel: t("sf.officeEdit.keepEditing"),
                          tone: "danger",
                        }).then((ok) => {
                          if (ok) onDeleteSheet(s.name);
                        });
                      }
                    }}
                  >
                    <X size={10} />
                  </span>
                )}
              </button>
            );
          })}

          {editMode && sheetPrompt?.mode === "add" && (
            <form className={editStyles.sheetInlineNameForm} onSubmit={submitSheetPrompt}>
              <input
                ref={sheetInputRef}
                type="text"
                className={editStyles.sheetInlineNameInput}
                value={sheetDraft}
                maxLength={31}
                placeholder={t("sf.officeEdit.xlsx.sheetNamePlaceholder")}
                aria-label={t("sf.officeEdit.xlsx.sheetNamePlaceholder")}
                onChange={(e) => {
                  setSheetDraft(e.target.value);
                  setSheetError("");
                }}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) {
                    if (e.key === "Enter") e.preventDefault();
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setSheetPrompt(null);
                    setSheetError("");
                  }
                }}
                onBlur={() => {
                  if (!sheetError) submitSheetPrompt();
                }}
              />
            </form>
          )}

          {editMode && onAddSheet && sheetPrompt?.mode !== "add" && (
            <button
              type="button"
              className={editStyles.sheetTabAddBtn}
              disabled={saving}
              title={t("sf.officeEdit.xlsx.addSheet")}
              aria-label={t("sf.officeEdit.xlsx.addSheet")}
              onClick={openAddSheet}
            >
              <Plus size={12} />
            </button>
          )}

          {sheetError && (
            <span className={editStyles.sheetInlineNameErr} role="alert">
              {sheetError}
            </span>
          )}
        </div>
      ) : (
        <span className="vl-viewer-statusbar-left">
          <FileSpreadsheet size={12} />
          <span>{sheet.name}</span>
        </span>
      )}

      <div className="vl-viewer-statusbar-right">
        {pagingError && (
          <span className="sheet-footer-meta" role="alert">
            {pagingError}
          </span>
        )}
        <span className="sheet-footer-meta">
          {editMode
            ? t("sf.officeEdit.xlsx.doubleClickHint")
            : filterText.trim()
              ? t("cm.sheet.matchedRows", { matched: matchedBodyRows, total: totalBodyRows })
              : t("cm.sheet.totalDims", { rows: sheet.totalRows, cols: sheet.totalCols })}
          {!editMode && sheet.totalRows > sheet.rows.length
            ? t("cm.sheet.rowRangeSuffix", {
                start: rowOffset + 1,
                end: rowOffset + sheet.rows.length,
              })
            : ""}
        </span>
        {!editMode && onLoadWindow && sheet.totalRows > sheet.rows.length && (
          <div className="sheet-pager">
            <button
              type="button"
              className="sheet-tab"
              disabled={pagingBusy || rowOffset <= 0}
              title={t("cm.sheet.prevPageTitle")}
              onClick={() => {
                const step = Math.max(1, sheet.rows.length);
                const targetStart = Math.max(0, rowOffset - step);
                const targetRow =
                  targetStart === 0
                    ? 1
                    : Math.min(sheet.totalRows, Math.max(step + 1, targetStart + Math.ceil(step / 2)));
                onLoadWindow(sheet.name, targetRow, columnOffset + 1);
              }}
            >
              <ChevronLeft size={11} />
              {t("cm.sheet.prevPage")}
            </button>
            <button
              type="button"
              className="sheet-tab"
              disabled={pagingBusy || rowOffset + sheet.rows.length >= sheet.totalRows}
              title={t("cm.sheet.nextPageTitle")}
              onClick={() => {
                const step = Math.max(1, sheet.rows.length);
                const targetStart = Math.min(Math.max(0, sheet.totalRows - step), rowOffset + step);
                const targetRow = Math.min(
                  sheet.totalRows,
                  Math.max(step + 1, targetStart + Math.ceil(step / 2))
                );
                onLoadWindow(sheet.name, targetRow, columnOffset + 1);
              }}
            >
              {t("cm.sheet.nextPage")}
              <ChevronRight size={11} />
            </button>
          </div>
        )}
      </div>
    </footer>
  );
}
