import type { SpreadsheetPreviewData, XlsxEditOp } from "@veloom/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  colIndexToLetter,
  createSpreadsheetEditHistory,
  parseExcelInputToOp,
  pushXlsxEditOp,
  pushXlsxEditOpBatch,
  redoXlsxEdit,
  type SpreadsheetEditHistory,
  undoXlsxEdit,
  validateExcelSheetName,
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
  const toast = useFloatingToast();
  const isXlsx = /\.xls[xm]$/i.test(filePath);
  const isDelimited = /\.(?:csv|tsv)$/i.test(filePath);
  const canEditXlsx = (isXlsx || isDelimited) && Boolean(projectRoot);
  const supportsSheets = isXlsx;
  const [editMode, setEditMode] = useState(false);
  const [history, setHistory] = useState<SpreadsheetEditHistory>(() => createSpreadsheetEditHistory(data));
  const [editingCell, setEditingCell] = useState<{ r: number; c: number } | null>(null);
  const [cellDraft, setCellDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const prevDataRef = useRef(data);
  const revisionRef = useRef<string | null>(data.revision ?? null);

  useEffect(() => {
    if (data.revision && (!editMode || history.current.ops.length === 0)) {
      revisionRef.current = data.revision;
    }
  }, [data.revision, editMode, history.current.ops.length]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const dataChanged = prevDataRef.current !== data;
    prevDataRef.current = data;
    if (!editMode) {
      setHistory(createSpreadsheetEditHistory(data));
      setEditingCell(null);
      return;
    }
    if (dataChanged) {
      setHistory((prev) => {
        if (prev.current.ops.length === 0 && prev.redoStack.length === 0) {
          return createSpreadsheetEditHistory(data);
        }
        return prev;
      });
    }
  }, [data, editMode]);

  const latestDataRef = useRef(data);
  latestDataRef.current = data;
  const prevFilePathRef = useRef(filePath);
  useEffect(() => {
    if (prevFilePathRef.current === filePath) return;
    prevFilePathRef.current = filePath;
    setEditMode(false);
    setEditingCell(null);
    setSaveError("");
    setSavedNotice(false);
    revisionRef.current = latestDataRef.current.revision ?? null;
    setHistory(createSpreadsheetEditHistory(latestDataRef.current));
  }, [filePath]);

  const activeData = editMode ? history.current.data : data;
  const dirtySet = new Set(history.current.dirtyCells);
  const unsavedCount = history.current.ops.length;

  const pushOp = useCallback((op: XlsxEditOp) => {
    setHistory((prev) => pushXlsxEditOp(prev, op));
    setSavedNotice(false);
    setSaveError("");
  }, []);

  const pushOpsBatch = useCallback((ops: readonly XlsxEditOp[]) => {
    if (ops.length === 0) return;
    setHistory((prev) => pushXlsxEditOpBatch(prev, ops));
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

  const exitEditMode = useCallback(
    async (hasPendingDraft = false): Promise<boolean> => {
      if (saving) return false;
      if (unsavedCount > 0 || hasPendingDraft) {
        const confirmed = await confirmAction({
          title: t("sf.officeEdit.discardConfirmTitle"),
          description: t("sf.officeEdit.discardConfirm"),
          confirmLabel: t("sf.officeEdit.cancelDiscard"),
          cancelLabel: t("sf.officeEdit.keepEditing"),
          tone: "danger",
        });
        if (!confirmed) return false;
      }
      setEditMode(false);
      setEditingCell(null);
      setSaveError("");
      setSavedNotice(false);
      setHistory(createSpreadsheetEditHistory(data));
      return true;
    },
    [data, saving, t, unsavedCount]
  );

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
      const previousNumber = sheet.numericRows?.[rowItem?.origRow ?? r]?.[c];
      const op = parseExcelInputToOp(sheet.name, cellRef, nextRaw, previousNumber);
      return previousNumber != null && op.value === previousNumber ? null : op;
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

  const insertCol = useCallback(
    (
      sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
      selection: SpreadsheetSelectionBounds | null
    ) => {
      if (!sheet) return;
      setEditingCell(null);
      const colOffset = sheet.columnOffset ?? 0;
      const beforeCol = selection ? selection.c1 + colOffset + 1 : sheet.totalCols + 1;
      pushOp({ op: "insert_cols", sheet: sheet.name, beforeCol, count: 1 });
    },
    [pushOp]
  );

  const deleteSelectedCols = useCallback(
    (
      sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
      selection: SpreadsheetSelectionBounds | null
    ) => {
      if (!sheet || !selection || sheet.totalCols <= 1) return;
      setEditingCell(null);
      const colOffset = sheet.columnOffset ?? 0;
      const startCol = selection.c1 + colOffset + 1;
      const count = Math.min(sheet.totalCols - 1, Math.max(1, selection.c2 - selection.c1 + 1));
      pushOp({ op: "delete_cols", sheet: sheet.name, startCol, count });
    },
    [pushOp]
  );

  const addSheet = useCallback(
    (name: string) => {
      if (!supportsSheets) return;
      const existingNames = history.current.data.sheets.map((s) => s.name);
      const validation = validateExcelSheetName(name, existingNames);
      if (!validation.ok) return;
      setEditingCell(null);
      const nextIdx = history.current.data.sheets.length;
      pushOp({ op: "add_sheet", name: validation.cleaned });
      onSelectSheetIndex(nextIdx);
      onSelectCell(0, 0);
    },
    [history.current.data.sheets, onSelectCell, onSelectSheetIndex, pushOp, supportsSheets]
  );

  const renameSheet = useCallback(
    (oldName: string, newName: string) => {
      if (!supportsSheets || !oldName || !newName || oldName === newName) return;
      const existingNames = history.current.data.sheets.map((s) => s.name);
      const validation = validateExcelSheetName(newName, existingNames, oldName);
      if (!validation.ok || validation.cleaned === oldName) return;
      setEditingCell(null);
      pushOp({ op: "rename_sheet", from: oldName, to: validation.cleaned });
    },
    [history.current.data.sheets, pushOp, supportsSheets]
  );

  const deleteSheet = useCallback(
    (name: string) => {
      if (!supportsSheets || history.current.data.sheets.length <= 1) return;
      const idx = history.current.data.sheets.findIndex((s) => s.name === name);
      if (idx < 0) return;
      setEditingCell(null);
      pushOp({ op: "delete_sheet", sheet: name });
      onSelectSheetIndex(Math.max(0, idx - 1));
      onSelectCell(0, 0);
    },
    [history.current.data.sheets, onSelectCell, onSelectSheetIndex, pushOp, supportsSheets]
  );

  const saveChanges = useCallback(
    async (
      sheet: SpreadsheetPreviewData["sheets"][number] | undefined,
      displayedRows: DisplayedRowItem[],
      selection: SpreadsheetSelectionBounds | null,
      formulaDraftValue: string,
      saveAsCopy = false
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
        const res = await getVeloomClient().files.editOffice({
          kind: isDelimited ? "delimited" : "xlsx",
          filePath,
          projectRoot,
          ops: opsToSend,
          ...(saveAsCopy ? { saveAsCopy: true } : {}),
          ...(revisionRef.current ? { expectedRevision: revisionRef.current } : {}),
        });
        const warnings = (res?.warnings ?? []).map((w) => w.trim()).filter(Boolean);
        const appliedOps = typeof res?.appliedOps === "number" ? res.appliedOps : undefined;
        const detail = warnings.join("; ") || res?.error?.trim() || "";
        if (appliedOps === 0) {
          const base = t("sf.officeEdit.saveNoneApplied");
          setSaveError(detail ? `${base}: ${detail}` : base);
          return;
        }
        if (appliedOps !== undefined && appliedOps < opsToSend.length) {
          const base = t("sf.officeEdit.savePartialWarning", {
            applied: appliedOps,
            total: opsToSend.length,
          });
          setSaveError(detail ? `${base}: ${detail}` : base);
          return;
        }
        if (warnings.length > 0) {
          setSaveError(`${t("sf.officeEdit.saveCompletedWithWarnings")}: ${warnings.join("; ")}`);
          return;
        }
        if (!res?.ok) {
          throw new Error(res?.error || t("sf.officeEdit.saveFailed"));
        }
        if (saveAsCopy) {
          toast.success(t("sf.officeEdit.savedCopy", { path: res.relativePath || res.path || "" }));
          return;
        }
        if (res.revision) revisionRef.current = res.revision;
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
      isDelimited,
      onReloadFromDisk,
      projectRoot,
      saving,
      t,
      toast,
    ]
  );

  return {
    canEditXlsx,
    supportsSheets,
    isDelimited,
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
    pushOpsBatch,
    handleUndo,
    handleRedo,
    insertRow,
    deleteSelectedRows,
    insertCol,
    deleteSelectedCols,
    addSheet,
    renameSheet,
    deleteSheet,
    saveChanges,
  };
}

export interface UseSpreadsheetFormulaSessionOptions {
  edit: ReturnType<typeof useSpreadsheetEdit>;
  sheet: SpreadsheetPreviewData["sheets"][number] | undefined;
  displayedRows: DisplayedRowItem[];
  selection: SpreadsheetSelectionBounds | null;
  colCount: number;
  sheetIdx: number;
  activeCellValue: string;
  activeCellRefLabel: string;
  onSelectCell: (r: number, c: number) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBack?: () => void;
}

export function useSpreadsheetFormulaSession({
  edit,
  sheet,
  displayedRows,
  selection,
  colCount,
  sheetIdx,
  activeCellValue,
  activeCellRefLabel,
  onSelectCell,
  onDirtyChange,
  onBack,
}: UseSpreadsheetFormulaSessionOptions) {
  const { t } = useT();
  const [formulaDraft, setFormulaDraft] = useState("");
  const formulaDraftRef = useRef("");
  const formulaInputRef = useRef<HTMLInputElement>(null);
  const formulaDirtyTargetRef = useRef<{ sheetName: string; r: number; c: number } | null>(null);
  const [hasPendingFormulaEdit, setHasPendingFormulaEdit] = useState(false);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const hasPendingInlineEdit = Boolean(
    edit.editMode &&
      edit.editingCell &&
      (displayedRows[edit.editingCell.r]?.cells[edit.editingCell.c] ?? "") !== edit.cellDraft
  );
  const hasPendingDraft = hasPendingInlineEdit || hasPendingFormulaEdit;
  const totalUnsavedCount = edit.unsavedCount + (hasPendingDraft ? 1 : 0);
  const isDirty = edit.editMode && totalUnsavedCount > 0;

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  const clearPendingFormulaTarget = useCallback(() => {
    formulaDirtyTargetRef.current = null;
    setHasPendingFormulaEdit(false);
  }, []);

  const syncFormulaDraft = useCallback((val: string) => {
    setFormulaDraft(val);
    formulaDraftRef.current = val;
  }, []);

  const lastSyncedCellKeyRef = useRef("");
  const cellSyncKey = `${sheetIdx}:${selection?.r1 ?? -1}:${selection?.c1 ?? -1}:${activeCellRefLabel}`;
  useEffect(() => {
    lastSyncedCellKeyRef.current = cellSyncKey;
    if (!edit.editMode) {
      formulaDirtyTargetRef.current = null;
      setHasPendingFormulaEdit(false);
      return;
    }
    const nextVal = edit.editingCell ? edit.cellDraft : activeCellValue;
    setFormulaDraft(nextVal);
    formulaDraftRef.current = nextVal;
    if (!edit.editingCell) {
      formulaDirtyTargetRef.current = null;
      setHasPendingFormulaEdit(false);
    }
  }, [cellSyncKey, activeCellValue, edit.cellDraft, edit.editMode, edit.editingCell]);

  const commitPendingEditsBeforeNavigation = useCallback(() => {
    if (!edit.editMode) return;
    if (edit.editingCell) {
      edit.commitCellEdit(
        sheet,
        displayedRows,
        edit.editingCell.r,
        edit.editingCell.c,
        edit.cellDraft,
        "none",
        colCount
      );
      clearPendingFormulaTarget();
      return;
    }
    const pendingTarget = formulaDirtyTargetRef.current;
    if (pendingTarget && sheet && pendingTarget.sheetName === sheet.name) {
      clearPendingFormulaTarget();
      edit.commitCellEdit(
        sheet,
        displayedRows,
        pendingTarget.r,
        pendingTarget.c,
        formulaDraftRef.current,
        "none",
        colCount
      );
    }
    if (formulaInputRef.current && document.activeElement === formulaInputRef.current) {
      formulaInputRef.current.blur();
    }
  }, [clearPendingFormulaTarget, colCount, displayedRows, edit, sheet]);

  const handleFormulaChange = useCallback(
    (val: string) => {
      syncFormulaDraft(val);
      if (edit.editingCell) {
        edit.setCellDraft(val);
      } else if (selection && sheet) {
        if (val !== activeCellValue) {
          formulaDirtyTargetRef.current = { sheetName: sheet.name, r: selection.r1, c: selection.c1 };
          setHasPendingFormulaEdit(true);
        } else {
          clearPendingFormulaTarget();
        }
      }
    },
    [activeCellValue, clearPendingFormulaTarget, edit, selection, sheet, syncFormulaDraft]
  );

  const handleFormulaCommit = useCallback(
    (advance: "down" | "right" | "none" = "none") => {
      if (edit.editingCell) {
        edit.commitCellEdit(
          sheet,
          displayedRows,
          edit.editingCell.r,
          edit.editingCell.c,
          formulaDraftRef.current,
          advance,
          colCount
        );
        clearPendingFormulaTarget();
        return;
      }
      const pendingTarget = formulaDirtyTargetRef.current;
      if (pendingTarget && sheet && pendingTarget.sheetName === sheet.name) {
        clearPendingFormulaTarget();
        edit.commitCellEdit(
          sheet,
          displayedRows,
          pendingTarget.r,
          pendingTarget.c,
          formulaDraftRef.current,
          advance,
          colCount
        );
        return;
      }
      if (advance !== "none" && selection) {
        const nextR =
          advance === "down"
            ? Math.min(Math.max(0, displayedRows.length - 1), selection.r1 + 1)
            : selection.r1;
        const nextC =
          advance === "right" ? Math.min(Math.max(0, colCount - 1), selection.c1 + 1) : selection.c1;
        onSelectCell(nextR, nextC);
      }
    },
    [clearPendingFormulaTarget, colCount, displayedRows, edit, onSelectCell, selection, sheet]
  );

  const handleFormulaRevert = useCallback(() => {
    clearPendingFormulaTarget();
    syncFormulaDraft(activeCellValue);
    edit.cancelInlineEdit();
  }, [activeCellValue, clearPendingFormulaTarget, edit, syncFormulaDraft]);

  const handleSave = useCallback(
    (saveAsCopy = false) => {
      clearPendingFormulaTarget();
      void edit.saveChanges(sheet, displayedRows, selection, formulaDraftRef.current, saveAsCopy);
    },
    [clearPendingFormulaTarget, displayedRows, edit, selection, sheet]
  );

  const handleRequestExitEdit = useCallback(() => {
    void edit.exitEditMode(hasPendingDraft).then((exited) => {
      if (exited) clearPendingFormulaTarget();
    });
  }, [clearPendingFormulaTarget, edit, hasPendingDraft]);

  const handleRequestBack = useCallback(async () => {
    if (!onBack) return;
    if (edit.editMode && totalUnsavedCount > 0) {
      const confirmed = await confirmAction({
        title: t("sf.officeEdit.discardConfirmTitle"),
        description: t("sf.officeEdit.discardBackConfirm", { count: totalUnsavedCount }),
        confirmLabel: t("sf.officeEdit.cancelDiscard"),
        cancelLabel: t("sf.officeEdit.keepEditing"),
        tone: "danger",
      });
      if (!confirmed) return;
    }
    onDirtyChangeRef.current?.(false);
    onBack();
  }, [edit.editMode, onBack, t, totalUnsavedCount]);

  return {
    formulaInputRef,
    formulaDraft,
    totalUnsavedCount,
    syncFormulaDraft,
    clearPendingFormulaTarget,
    commitPendingEditsBeforeNavigation,
    handleFormulaChange,
    handleFormulaCommit,
    handleFormulaRevert,
    handleSave,
    handleRequestExitEdit,
    handleRequestBack,
  };
}
