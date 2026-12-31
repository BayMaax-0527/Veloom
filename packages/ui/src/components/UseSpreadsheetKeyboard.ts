import type { SpreadsheetPreviewData, XlsxEditOp } from "@veloom/shared";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { useFloatingToast } from "./FloatingToast.js";
import { colIndexToLetter, parseClipboardTsvMatrix, parseExcelInputToOp } from "./SpreadsheetEditHelpers.js";
import type { DisplayedRowItem, SpreadsheetSelectionBounds } from "./UseSpreadsheetEdit.js";

export interface UseSpreadsheetKeyboardOptions {
  editMode: boolean;
  sheet: SpreadsheetPreviewData["sheets"][number] | undefined;
  displayedRows: DisplayedRowItem[];
  colCount: number;
  selection: (SpreadsheetSelectionBounds & { previewText: string }) | null;
  startCell: { r: number; c: number } | null;
  endCell: { r: number; c: number } | null;
  editingCell: { r: number; c: number } | null;
  activeCellValue: string;
  rowOffset: number;
  columnOffset: number;
  gridRef: React.RefObject<HTMLTableElement | null>;
  onSelectRange: (start: { r: number; c: number }, end: { r: number; c: number }) => void;
  onSelectCell: (r: number, c: number) => void;
  onStartInlineEdit: (r: number, c: number, initialValue: string) => void;
  onPushOpsBatch: (ops: readonly XlsxEditOp[]) => void;
  onCommitPending: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSave: () => void;
  onOpenReadFilter: () => void;
}

export function useSpreadsheetKeyboard({
  editMode,
  sheet,
  displayedRows,
  colCount,
  selection,
  startCell,
  endCell,
  editingCell,
  activeCellValue,
  rowOffset,
  columnOffset,
  gridRef,
  onSelectRange,
  onSelectCell,
  onStartInlineEdit,
  onPushOpsBatch,
  onCommitPending,
  onUndo,
  onRedo,
  onSave,
  onOpenReadFilter,
}: UseSpreadsheetKeyboardOptions) {
  const { t } = useT();
  const toast = useFloatingToast();
  const [editFindOpen, setEditFindOpen] = useState(false);
  const [editFindFocusNonce, setEditFindFocusNonce] = useState(0);
  const [editFindQuery, setEditFindQuery] = useState("");
  const [editFindIdx, setEditFindIdx] = useState(0);

  const editFindMatches = useMemo(() => {
    const q = editFindQuery.trim().toLowerCase();
    if (!editMode || !editFindOpen || !q) return [] as Array<{ r: number; c: number; origRow: number }>;
    const hits: Array<{ r: number; c: number; origRow: number }> = [];
    displayedRows.forEach((rowItem, dispRow) => {
      rowItem.cells.forEach((cell, c) => {
        if (cell.toLowerCase().includes(q)) hits.push({ r: dispRow, c, origRow: rowItem.origRow });
      });
    });
    return hits;
  }, [displayedRows, editFindOpen, editFindQuery, editMode]);

  useEffect(() => {
    setEditFindIdx(0);
  }, [editFindQuery, sheet?.name]);

  useEffect(() => {
    if (!editMode) {
      setEditFindOpen(false);
      return;
    }
    const hit = editFindMatches[editFindIdx];
    if (!hit) return;
    onSelectCell(hit.r, hit.c);
    gridRef.current
      ?.querySelector(`td[data-disp-row="${hit.r}"][data-col="${hit.c}"]`)
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [editFindIdx, editFindMatches, editMode, gridRef, onSelectCell]);

  const scrollCellIntoView = useCallback(
    (dispRow: number, col: number) => {
      gridRef.current
        ?.querySelector(`td[data-disp-row="${dispRow}"][data-col="${col}"]`)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    },
    [gridRef]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (isImeComposing(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();
      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const targetEl = e.target instanceof HTMLElement ? e.target : null;
      const isEditableField = (el: HTMLElement | null) =>
        Boolean(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable));
      const inTextField = isEditableField(activeEl) || isEditableField(targetEl);

      if (mod && lower === "f") {
        e.preventDefault();
        if (editMode) {
          setEditFindOpen(true);
          setEditFindFocusNonce((n) => n + 1);
        } else {
          onOpenReadFilter();
        }
        return;
      }

      if (mod && lower === "c" && !inTextField && selection) {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          e.preventDefault();
          void navigator.clipboard.writeText(selection.previewText).catch(() => {});
          toast.success(t("sf.officeEdit.xlsx.copiedSelection"));
        }
        return;
      }

      if (!editMode) return;

      if (mod && lower === "s") {
        e.preventDefault();
        onSave();
        return;
      }
      if (mod && lower === "z" && !editingCell && !inTextField) {
        e.preventDefault();
        if (e.shiftKey) onRedo();
        else onUndo();
        return;
      }

      if (editingCell || inTextField) return;

      // Arrow key navigation + Shift+Arrow range extension
      if (
        (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowRight") &&
        displayedRows.length > 0 &&
        colCount > 0
      ) {
        e.preventDefault();
        onCommitPending();
        const anchor = startCell ?? { r: 0, c: 0 };
        const cursor = endCell ?? anchor;
        const dr = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
        const dc = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
        const nextR = Math.max(0, Math.min(displayedRows.length - 1, cursor.r + dr));
        const nextC = Math.max(0, Math.min(colCount - 1, cursor.c + dc));
        if (e.shiftKey) {
          onSelectRange(anchor, { r: nextR, c: nextC });
        } else {
          onSelectCell(nextR, nextC);
        }
        scrollCellIntoView(nextR, nextC);
        return;
      }

      // Delete / Backspace clears entire selected range as a single undoable batch
      if ((e.key === "Delete" || e.key === "Backspace") && selection && sheet) {
        e.preventDefault();
        const ops: XlsxEditOp[] = [];
        for (let r = selection.r1; r <= selection.r2; r += 1) {
          const rowItem = displayedRows[r];
          if (!rowItem) continue;
          const absRow = rowItem.origRow + rowOffset + 1;
          for (let c = selection.c1; c <= selection.c2; c += 1) {
            if ((rowItem.cells[c] ?? "") === "") continue;
            const cellRef = `${colIndexToLetter(c + columnOffset)}${absRow}`;
            ops.push({ op: "set_cell", sheet: sheet.name, cell: cellRef, value: null });
          }
        }
        if (ops.length > 0) onPushOpsBatch(ops);
        return;
      }

      if (selection && (e.key === "Enter" || e.key === "F2")) {
        e.preventDefault();
        onStartInlineEdit(selection.r1, selection.c1, activeCellValue);
        return;
      }

      // Direct printable character typing immediately edits active cell
      if (selection && !mod && !e.altKey && e.key.length === 1 && !e.repeat) {
        e.preventDefault();
        onStartInlineEdit(selection.r1, selection.c1, e.key);
      }
    },
    [
      activeCellValue,
      colCount,
      columnOffset,
      displayedRows,
      editMode,
      editingCell,
      endCell,
      onCommitPending,
      onOpenReadFilter,
      onPushOpsBatch,
      onRedo,
      onSave,
      onSelectCell,
      onSelectRange,
      onStartInlineEdit,
      onUndo,
      rowOffset,
      scrollCellIntoView,
      selection,
      sheet,
      startCell,
      t,
      toast,
    ]
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (!editMode || editingCell || !selection || !sheet) return;
      const targetEl = e.target instanceof HTMLElement ? e.target : null;
      if (targetEl && (targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA")) return;
      const raw = e.clipboardData?.getData("text/plain") ?? "";
      if (!raw) return;
      e.preventDefault();
      const { matrix, truncated } = parseClipboardTsvMatrix(raw, 500);
      if (matrix.length === 0) return;
      const ops: XlsxEditOp[] = [];
      for (let rOff = 0; rOff < matrix.length; rOff += 1) {
        const targetDispRow = selection.r1 + rOff;
        const rowItem = displayedRows[targetDispRow];
        const absRow = rowItem ? rowItem.origRow + rowOffset + 1 : selection.r1 + rOff + rowOffset + 1;
        const rowVals = matrix[rOff]!;
        for (let cOff = 0; cOff < rowVals.length; cOff += 1) {
          const absCol = selection.c1 + cOff + columnOffset;
          const cellRef = `${colIndexToLetter(absCol)}${absRow}`;
          const previousNumber =
            sheet.numericRows?.[rowItem?.origRow ?? targetDispRow]?.[selection.c1 + cOff];
          ops.push(parseExcelInputToOp(sheet.name, cellRef, rowVals[cOff]!, previousNumber));
        }
      }
      if (ops.length > 0) {
        onPushOpsBatch(ops);
        toast.success(t("sf.officeEdit.xlsx.pastedCells", { count: ops.length }));
      }
      if (truncated) {
        toast.info(t("sf.officeEdit.xlsx.pasteTruncated"));
      }
    },
    [
      columnOffset,
      displayedRows,
      editMode,
      editingCell,
      onPushOpsBatch,
      rowOffset,
      selection,
      sheet,
      t,
      toast,
    ]
  );

  const activeSearchHitKey =
    editMode && editFindOpen && editFindMatches[editFindIdx]
      ? `${editFindMatches[editFindIdx]!.origRow}:${editFindMatches[editFindIdx]!.c}`
      : null;

  return {
    editFindOpen,
    setEditFindOpen,
    editFindFocusNonce,
    editFindQuery,
    setEditFindQuery,
    editFindIdx,
    editFindCount: editFindMatches.length,
    activeSearchHitKey,
    toggleEditFind: () => {
      setEditFindOpen((v) => !v);
      setEditFindFocusNonce((n) => n + 1);
    },
    prevEditFindHit: () =>
      setEditFindIdx((i) =>
        editFindMatches.length === 0 ? 0 : (i - 1 + editFindMatches.length) % editFindMatches.length
      ),
    nextEditFindHit: () =>
      setEditFindIdx((i) => (editFindMatches.length === 0 ? 0 : (i + 1) % editFindMatches.length)),
    handleKeyDown,
    handlePaste,
  };
}
