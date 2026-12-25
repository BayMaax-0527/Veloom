import { useCallback, useEffect, useRef, useState } from "react";
import type { SpreadsheetPreviewData, XlsxEditOp } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import {
  colIndexToLetter,
  createSpreadsheetEditHistory,
  parseExcelInputToOp,
  pushXlsxEditOp,
  redoXlsxEdit,
  type SpreadsheetEditHistory,
  undoXlsxEdit,
} from "./SpreadsheetEditHelpers.js";

export interface DisplayedRowItem {
  origRow: number;
  cells: string[];
}

export interface SpreadsheetSelectionBounds {
  r1: number;
  r2: number;
  c1: number;
  c2: number;
}

export interface UseSpreadsheetEditOptions {
  data: SpreadsheetPreviewData;
  filePath: string;
  projectRoot: string;
  onReloadFromDisk?: () => Promise<boolean | void> | void;
  onPrepareEnterEdit: () => void;
  onSelectCell: (r: number, c: number) => void;
  onSelectSheetIndex: (idx: number) => void;
}

export function useSpreadsheetEdit({
  data,
  filePath,
  projectRoot,
  onReloadFromDisk,
  onPrepareEnterEdit,
  onSelectCell,
  onSelectSheetIndex,
}: UseSpreadsheetEditOptions) {
  const { t } = useT();
  const canEditXlsx = filePath.toLowerCase().endsWith(".xlsx") && Boolean(projectRoot);
  const [editMode, setEditMode] = useState(false);
  const [history, setHistory] = useState<SpreadsheetEditHistory>(() => createSpreadsheetEditHistory(data));
  const [editingCell, setEditingCell] = useState<{ r: number; c: number } | null>(null);
  const [cellDraft, setCellDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  // Reset history when switching files or receiving fresh disk data while clean
  useEffect(() => {
    if (!editMode || history.current.ops.length === 0) {
      setHistory(createSpreadsheetEditHistory(data));
      setEditingCell(null);
    }
  }, [data, editMode, history.current.ops.length]);

  useEffect(() => {
    setEditMode(false);
    setEditingCell(null);
    setSaveError("");
    setSavedNotice(false);
    setHistory(createSpreadsheetEditHistory(data));
  }, [filePath]);

  const activeData = editMode ? history.current.data : data;
  const dirtySet = new Set(history.current.dirtyCells);
  const unsavedCount = history.current.ops.length;

  const pushOp = useCallback((op: XlsxEditOp) => {
    setHistory((prev) => pushXlsxEditOp(prev, op));
    setSavedNotice(false);
    setSaveError("");
  }, []);

  const enterEditMode = useCallback(() => {
    if (!canEditXlsx) return;
    onPrepareEnterEdit();
    setHistory(createSpreadsheetEditHistory(data));
    setEditingCell(null);
    setSaveError("");
    setSavedNotice(false);
    setEditMode(true);
    onSelectCell(0, 0);
  }, [canEditXlsx, data, onPrepareEnterEdit, onSelectCell]);

  const exitEditMode = useCallback(() => {
    setEditMode(false);
    setEditingCell(null);
    setSaveError("");
    setSavedNotice(false);
    setHistory(createSpreadsheetEditHistory(data));
  }, [data]);

  const startInlineEdit = useCallback((r: number, c: number, currentVal: string) => {
    setEditingCell({ r, c });
    setCellDraft(currentVal);
  }, []);

  const cancelInlineEdit = useCallback(() => {
    setEditingCell(null);
  }, []);

  const buildCellOpIfChanged = useCallback(
    (
      sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
      displayedRows: DisplayedRowItem[],
      r: number,
      c: number,
      nextRaw: string
    ): XlsxEditOp | null => {
      if (!sheet) return null;
      const rowItem = displayedRows[r];
      const currentVal = rowItem?.cells[c] ?? "";
      if (nextRaw === currentVal) return null;
      const absRow = (rowItem?.origRow ?? r) + (sheet.rowOffset ?? 0) + 1;
      const absCol = c + (sheet.columnOffset ?? 0);
      const cellRef = `${colIndexToLetter(absCol)}${absRow}`;
      return parseExcelInputToOp(sheet.name, cellRef, nextRaw);
    },
    []
  );

  const commitCellEdit = useCallback(
    (
      sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
      displayedRows: DisplayedRowItem[],
      r: number,
      c: number,
      nextRaw: string,
      advance: "down" | "right" | "none" = "none",
      colCount = 1
    ) => {
      const op = buildCellOpIfChanged(sheet, displayedRows, r, c, nextRaw);
      if (op) pushOp(op);
      setEditingCell(null);
      if (advance === "down") {
        onSelectCell(Math.min(Math.max(0, displayedRows.length - 1), r + 1), c);
      } else if (advance === "right") {
        onSelectCell(r, Math.min(Math.max(0, colCount - 1), c + 1));
      }
    },
    [buildCellOpIfChanged, onSelectCell, pushOp]
  );

  const handleUndo = useCallback(() => {
    setEditingCell(null);
    setHistory((prev) => undoXlsxEdit(prev));
    setSaveError("");
  }, []);

  const handleRedo = useCallback(() => {
    setEditingCell(null);
    setHistory((prev) => redoXlsxEdit(prev));
    setSaveError("");
  }, []);

  const insertRow = useCallback(
    (
      sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
      displayedRows: DisplayedRowItem[],
      selection: SpreadsheetSelectionBounds | null
    ) => {
      if (!sheet) return;
      setEditingCell(null);
      const rowOffset = sheet.rowOffset ?? 0;
      const beforeRow = selection
        ? (displayedRows[selection.r1]?.origRow ?? selection.r1) + rowOffset + 1
        : sheet.totalRows + 1;
      pushOp({ op: "insert_rows", sheet: sheet.name, beforeRow, count: 1 });
    },
    [pushOp]
  );

  const deleteSelectedRows = useCallback(
    (
      sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
      displayedRows: DisplayedRowItem[],
      selection: SpreadsheetSelectionBounds | null
    ) => {
      if (!sheet || !selection || sheet.totalRows <= 1) return;
      setEditingCell(null);
      const rowOffset = sheet.rowOffset ?? 0;
      const startRow = (displayedRows[selection.r1]?.origRow ?? selection.r1) + rowOffset + 1;
      const count = Math.min(sheet.totalRows - 1, Math.max(1, selection.r2 - selection.r1 + 1));
      pushOp({ op: "delete_rows", sheet: sheet.name, startRow, count });
    },
    [pushOp]
  );

  const addSheet = useCallback(
    (name: string) => {
      setEditingCell(null);
      const nextIdx = history.current.data.sheets.length;
      pushOp({ op: "add_sheet", name });
      onSelectSheetIndex(nextIdx);
      onSelectCell(0, 0);
    },
    [history.current.data.sheets.length, onSelectCell, onSelectSheetIndex, pushOp]
  );

  const renameSheet = useCallback(
    (oldName: string, newName: string) => {
      if (!oldName || !newName || oldName === newName) return;
      setEditingCell(null);
      pushOp({ op: "rename_sheet", from: oldName, to: newName });
    },
    [pushOp]
  );

  const saveChanges = useCallback(
    async (
      sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
      displayedRows: DisplayedRowItem[],
      selection: SpreadsheetSelectionBounds | null,
      formulaDraftValue: string
    ) => {
      if (!canEditXlsx || saving) return;
      let opsToSend = history.current.ops;
      let pendingOp: XlsxEditOp | null = null;
      if (editingCell) {
        pendingOp = buildCellOpIfChanged(sheet, displayedRows, editingCell.r, editingCell.c, cellDraft);
      } else if (selection) {
        pendingOp = buildCellOpIfChanged(sheet, displayedRows, selection.r1, selection.c1, formulaDraftValue);
      }
      if (pendingOp) {
        opsToSend = [...opsToSend, pendingOp];
        setHistory((prev) => pushXlsxEditOp(prev, pendingOp!));
        setEditingCell(null);
      }
      if (opsToSend.length === 0) return;

      setSaving(true);
      setSaveError("");
      try {
        const res = await window.veloom.files.editOffice({
          kind: "xlsx",
          filePath,
          projectRoot,
          ops: opsToSend,
        });
        if (!res?.ok) {
          throw new Error(res?.error || t("sf.officeEdit.saveFailed"));
        }
        setHistory((prev) => ({
          current: { data: prev.current.data, ops: [], dirtyCells: [] },
          undoStack: [],
          redoStack: [],
        }));
        setSavedNotice(true);
        if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
        savedTimerRef.current = window.setTimeout(() => setSavedNotice(false), 3000);
        await onReloadFromDisk?.();
      } catch (err) {
        setSaveError(formatIpcError(err, t("sf.officeEdit.saveFailed")));
      } finally {
        setSaving(false);
      }
    },
    [
      buildCellOpIfChanged,
      canEditXlsx,
      cellDraft,
      editingCell,
      filePath,
      history.current.ops,
      onReloadFromDisk,
      projectRoot,
      saving,
      t,
    ]
  );

  return {
    canEditXlsx,
    editMode,
    activeData,
    dirtySet,
    unsavedCount,
    canUndo: history.undoStack.length > 0,
    canRedo: history.redoStack.length > 0,
    editingCell,
    cellDraft,
    setCellDraft,
    saving,
    saveError,
    setSaveError,
    savedNotice,
    enterEditMode,
    exitEditMode,
    startInlineEdit,
    cancelInlineEdit,
    commitCellEdit,
    handleUndo,
    handleRedo,
    insertRow,
    deleteSelectedRows,
    addSheet,
    renameSheet,
    saveChanges,
  };
}
