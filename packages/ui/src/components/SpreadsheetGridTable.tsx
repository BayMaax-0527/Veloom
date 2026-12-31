import type { SpreadsheetPreviewData } from "@veloom/shared";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import type React from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { colIndexToLetter } from "./SpreadsheetEditHelpers.js";
import type { DisplayedRowItem, SpreadsheetSelectionBounds } from "./UseSpreadsheetEdit.js";

export interface SpreadsheetGridTableProps {
  gridRef: React.RefObject<HTMLTableElement | null>;
  inlineInputRef: React.RefObject<HTMLInputElement | null>;
  sheet: SpreadsheetPreviewData["sheets"][number];
  displayedRows: DisplayedRowItem[];
  colCount: number;
  rowOffset: number;
  columnOffset: number;
  selMode: "cells" | "rows" | "cols" | "all";
  selection: SpreadsheetSelectionBounds | null;
  dragMode: "cells" | "rows" | "cols" | null;
  sortCol: number | null;
  sortDir: "asc" | "desc";
  editMode: boolean;
  editingCell: { r: number; c: number } | null;
  cellDraft: string;
  dirtySet: ReadonlySet<string>;
  activeSearchHitKey: string | null;
  onCellDraftChange: (value: string) => void;
  onSyncFormulaDraft: (value: string) => void;
  onCommitPending: () => void;
  onSelectAll: () => void;
  onBeginColSelection: (c: number, shiftKey: boolean) => void;
  onBeginRowSelection: (dispRow: number, shiftKey: boolean) => void;
  onBeginCellSelection: (dispRow: number, c: number, shiftKey: boolean) => void;
  onExtendDragSelection: (dispRow: number, c: number) => void;
  onToggleColumnSort: (colIdx: number) => void;
  onStartInlineEdit: (dispRow: number, c: number, currentVal: string) => void;
  onCancelInlineEdit: () => void;
  onCommitCellEdit: (
    sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
    displayedRows: DisplayedRowItem[],
    r: number,
    c: number,
    nextRaw: string,
    advance: "down" | "right" | "none",
    colCount: number
  ) => void;
}

export function SpreadsheetGridTable({
  gridRef,
  inlineInputRef,
  sheet,
  displayedRows,
  colCount,
  rowOffset,
  columnOffset,
  selMode,
  selection,
  dragMode,
  sortCol,
  sortDir,
  editMode,
  editingCell,
  cellDraft,
  dirtySet,
  activeSearchHitKey,
  onCellDraftChange,
  onSyncFormulaDraft,
  onCommitPending,
  onSelectAll,
  onBeginColSelection,
  onBeginRowSelection,
  onBeginCellSelection,
  onExtendDragSelection,
  onToggleColumnSort,
  onStartInlineEdit,
  onCancelInlineEdit,
  onCommitCellEdit,
}: SpreadsheetGridTableProps) {
  const { t } = useT();

  return (
    <table className={`sheet-table${dragMode ? " is-dragging" : ""}`} ref={gridRef}>
      <thead>
        <tr>
          <th
            className={`sheet-corner${selMode === "all" && selection ? " is-in-selection" : ""}`}
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              onCommitPending();
              onSelectAll();
            }}
          />
          {Array.from({ length: colCount }).map((_, c) => {
            const colSelected = Boolean(selection && c >= selection.c1 && c <= selection.c2);
            return (
              <th
                key={c}
                data-col-head={c}
                className={`sheet-col-head${sortCol === c ? " is-sorted" : ""}${colSelected ? " is-in-selection" : ""}`}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  onCommitPending();
                  onBeginColSelection(c, e.shiftKey);
                }}
                onMouseEnter={() => onExtendDragSelection(Math.max(0, displayedRows.length - 1), c)}
              >
                <span className="sheet-col-head-inner">
                  <span>{colIndexToLetter(c + columnOffset)}</span>
                  <button
                    type="button"
                    className={`sheet-col-sort-btn${sortCol === c ? " is-active" : ""}`}
                    title={t("cm.sheet.sortByCol")}
                    aria-label={t("cm.sheet.sortByCol")}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleColumnSort(c);
                    }}
                  >
                    {sortCol === c ? (
                      sortDir === "asc" ? (
                        <ArrowUp size={10} />
                      ) : (
                        <ArrowDown size={10} />
                      )
                    ) : (
                      <ArrowUpDown size={10} />
                    )}
                  </button>
                </span>
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {displayedRows.map(({ origRow, cells }, dispRow) => {
          const rowSelected = Boolean(selection && dispRow >= selection.r1 && dispRow <= selection.r2);
          return (
            <tr key={origRow}>
              <td
                data-row-head={dispRow}
                className={`sheet-rownum${rowSelected ? " is-in-selection" : ""}`}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  onCommitPending();
                  onBeginRowSelection(dispRow, e.shiftKey);
                }}
                onMouseEnter={() => onExtendDragSelection(dispRow, Math.max(0, colCount - 1))}
              >
                {origRow + rowOffset + 1}
              </td>
              {Array.from({ length: colCount }).map((_, c) => {
                const cell = cells[c] ?? "";
                const label = sheet.rows[origRow]?.[c] ?? cell;
                const isEditingThis = editMode && editingCell?.r === dispRow && editingCell?.c === c;
                const cellRefKey = `${sheet.name}!${colIndexToLetter(c + columnOffset)}${origRow + rowOffset + 1}`;
                const isDirty = editMode && dirtySet.has(cellRefKey);
                const isSelected = Boolean(
                  selection &&
                    dispRow >= selection.r1 &&
                    dispRow <= selection.r2 &&
                    c >= selection.c1 &&
                    c <= selection.c2
                );
                const isSearchHit = activeSearchHitKey === `${origRow}:${c}`;
                const cellClasses = [
                  "sheet-cell",
                  isSelected ? "selected" : "",
                  isSelected && !isEditingThis && dispRow === selection!.r1 ? "sel-top" : "",
                  isSelected && !isEditingThis && dispRow === selection!.r2 ? "sel-bottom" : "",
                  isSelected && !isEditingThis && c === selection!.c1 ? "sel-left" : "",
                  isSelected && !isEditingThis && c === selection!.c2 ? "sel-right" : "",
                  isDirty ? editStyles.cellDirty : "",
                  isEditingThis ? editStyles.cellEditing : "",
                  isSearchHit ? editStyles.sheetSearchHit : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                return (
                  <td
                    key={c}
                    data-row={origRow}
                    data-disp-row={dispRow}
                    data-col={c}
                    data-editing={isEditingThis ? "true" : undefined}
                    data-dirty={isDirty ? "true" : undefined}
                    className={cellClasses}
                    onMouseDown={(e) => {
                      if (isEditingThis) return;
                      if (e.button !== 0) return;
                      e.preventDefault();
                      onCommitPending();
                      onBeginCellSelection(dispRow, c, e.shiftKey);
                    }}
                    onDoubleClick={() => {
                      if (!editMode) return;
                      onCommitPending();
                      onStartInlineEdit(dispRow, c, cell);
                    }}
                    onMouseEnter={() => onExtendDragSelection(dispRow, c)}
                    title={label}
                  >
                    {isEditingThis ? (
                      <input
                        ref={inlineInputRef}
                        type="text"
                        className={editStyles.inlineCellEditor}
                        value={cellDraft}
                        onChange={(e) => {
                          onCellDraftChange(e.target.value);
                          onSyncFormulaDraft(e.target.value);
                        }}
                        onBlur={() =>
                          onCommitCellEdit(sheet, displayedRows, dispRow, c, cellDraft, "none", colCount)
                        }
                        onKeyDown={(e) => {
                          if (isImeComposing(e)) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            onCommitCellEdit(sheet, displayedRows, dispRow, c, cellDraft, "down", colCount);
                          } else if (e.key === "Tab") {
                            e.preventDefault();
                            onCommitCellEdit(sheet, displayedRows, dispRow, c, cellDraft, "right", colCount);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            onCancelInlineEdit();
                            onSyncFormulaDraft(cell);
                          }
                        }}
                      />
                    ) : (
                      label
                    )}
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
