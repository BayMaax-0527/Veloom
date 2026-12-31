import type { SpreadsheetPreviewData, SpreadsheetSearchLocation } from "@veloom/shared";
import { ArrowLeft, Check, Copy, Edit3, FileSpreadsheet, Loader2, Search, Sparkles, X } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import extraStyles from "./ExtraFormatPreview.module.css";
import { isLegacyXlsExt } from "./ExtraFormatTypes.js";
import { OfficeFindReplaceBar } from "./OfficeFindReplaceBar.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import type { PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";
import { colIndexToLetter, computeSpreadsheetSelection } from "./SpreadsheetEditHelpers.js";
import { SpreadsheetFormulaStrip, SpreadsheetTopTools } from "./SpreadsheetEditorBar.js";
import { SpreadsheetFloatingSelection, SpreadsheetFooter } from "./SpreadsheetFooter.js";
import { SpreadsheetGridTable } from "./SpreadsheetGridTable.js";
import { useSpreadsheetEdit, useSpreadsheetFormulaSession } from "./UseSpreadsheetEdit.js";
import { useSpreadsheetKeyboard } from "./UseSpreadsheetKeyboard.js";

interface Props {
  relativePath: string;
  fileName?: string;
  data: SpreadsheetPreviewData;
  target?: SpreadsheetSearchLocation;
  readWindow?: (target: SpreadsheetSearchLocation) => Promise<SpreadsheetPreviewData>;
  filePath: string;
  projectRoot: string;
  onReloadFromDisk?: () => Promise<boolean | void> | void;
  onDirtyChange?: (dirty: boolean) => void;
  compact?: boolean;
  askLabel?: string;
  onBack?: () => void;
  fileActions?: React.ReactNode;
  extraToolbarItems?: ToolbarActionItem[];
  onAskHere?: () => void;
  onRangeSelected: (
    anchor: { range: string; sourceRange?: string; selectedRows?: number[]; previewText: string } | null
  ) => void;
  onAskAiForRange: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function SpreadsheetPreview(props: Props) {
  const { t } = useT();
  const { data, target, filePath, projectRoot, readWindow } = props;
  const sheet = data.sheets.find((item) => item.name === target?.sheet);
  const needsWindow = Boolean(
    target && sheet && (target.row > sheet.rows.length || target.column > (sheet.rows[0]?.length ?? 0))
  );
  const [manualWindow, setManualWindow] = useState<{
    source: SpreadsheetPreviewData;
    data: SpreadsheetPreviewData;
  } | null>(null);
  const [pagingBusy, setPagingBusy] = useState(false);
  const [pagingError, setPagingError] = useState("");
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current++;
    };
  }, []);
  const [windowResult, setWindowResult] = useState<{
    source: SpreadsheetPreviewData;
    target: SpreadsheetSearchLocation;
    data?: SpreadsheetPreviewData;
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (!target || !needsWindow) return;
    let cancelled = false;
    void (
      readWindow ? readWindow(target) : getVeloomClient().files.readSpreadsheet(filePath, projectRoot, target)
    ).then(
      (next) => {
        if (!cancelled) setWindowResult({ source: data, target, data: next });
      },
      (error) => {
        if (!cancelled) {
          setWindowResult({
            source: data,
            target,
            error: formatIpcError(error, t("cm.sheet.locateFailed")),
          });
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [target, data, needsWindow, filePath, projectRoot, readWindow, t]);

  const handleLoadWindow = async (sheetName: string, centerRow: number, centerColumn: number) => {
    const seq = ++loadSeqRef.current;
    setPagingBusy(true);
    setPagingError("");
    try {
      const location: SpreadsheetSearchLocation = {
        kind: "spreadsheet",
        sheet: sheetName,
        row: Math.max(1, centerRow),
        column: Math.max(1, centerColumn),
      };
      const next = await (readWindow
        ? readWindow(location)
        : getVeloomClient().files.readSpreadsheet(filePath, projectRoot, location));
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setManualWindow({ source: data, data: next });
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setPagingError(formatIpcError(err, t("cm.sheet.pagingFailed")));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setPagingBusy(false);
    }
  };

  const activeData =
    manualWindow?.source === data
      ? manualWindow.data
      : needsWindow
        ? windowResult?.source === data && windowResult.target === target
          ? windowResult.data
          : undefined
        : data;

  if (needsWindow && manualWindow?.source !== data) {
    if (windowResult?.source !== data || windowResult.target !== target) {
      return <div className="sheet-empty">{t("cm.sheet.locatingCell")}</div>;
    }
    if (!windowResult.data) return <div className="sheet-empty">{windowResult.error}</div>;
  }
  return (
    <SpreadsheetGrid
      {...props}
      data={activeData ?? data}
      pagingBusy={pagingBusy}
      pagingError={pagingError}
      onLoadWindow={handleLoadWindow}
    />
  );
}

function SpreadsheetGrid({
  relativePath,
  fileName,
  data,
  target,
  filePath,
  projectRoot,
  onReloadFromDisk,
  onDirtyChange,
  compact = false,
  askLabel,
  onBack,
  fileActions,
  extraToolbarItems,
  onAskHere,
  onRangeSelected,
  onAskAiForRange,
  onAskAiScoped,
  pagingBusy = false,
  pagingError = "",
  onLoadWindow,
}: Props & {
  pagingBusy?: boolean;
  pagingError?: string;
  onLoadWindow?: (sheetName: string, centerRow: number, centerColumn: number) => void;
}) {
  const { t } = useT();
  const resolvedAskLabel = askLabel ?? t("cm.sheet.askAi");
  const [sheetIdx, setSheetIdx] = useState(0);
  const [selMode, setSelMode] = useState<"cells" | "rows" | "cols" | "all">("cells");
  const [startCell, setStartCell] = useState<{ r: number; c: number } | null>(null);
  const [endCell, setEndCell] = useState<{ r: number; c: number } | null>(null);
  const [dragMode, setDragMode] = useState<"cells" | "rows" | "cols" | null>(null);
  const dragModeRef = useRef<"cells" | "rows" | "cols" | null>(null);
  const [filterText, setFilterText] = useState("");
  const [filterExpanded, setFilterExpanded] = useState(false);
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [suppressInitialEditFloat, setSuppressInitialEditFloat] = useState(false);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const sheetWrapRef = useRef<HTMLDivElement>(null);
  const wasInlineEditingRef = useRef(false);

  const handlePrepareEnterEdit = useCallback(() => {
    setFilterText("");
    setFilterExpanded(false);
    setSortCol(null);
    setSuppressInitialEditFloat(true);
  }, []);

  const handleSelectCell = useCallback((r: number, c: number) => {
    setSelMode("cells");
    setStartCell({ r, c });
    setEndCell({ r, c });
  }, []);

  const handleSelectRange = useCallback((start: { r: number; c: number }, end: { r: number; c: number }) => {
    setSelMode("cells");
    setStartCell(start);
    setEndCell(end);
  }, []);

  const edit = useSpreadsheetEdit({
    data,
    filePath,
    projectRoot,
    onReloadFromDisk,
    onPrepareEnterEdit: handlePrepareEnterEdit,
    onSelectCell: handleSelectCell,
    onSelectSheetIndex: setSheetIdx,
  });

  const activeData = edit.activeData;
  const filterInputRef = useRef<HTMLInputElement>(null);
  const sheet = activeData.sheets[sheetIdx] ?? activeData.sheets[0];
  const rowOffset = sheet?.rowOffset ?? 0;
  const columnOffset = sheet?.columnOffset ?? 0;
  const sheetScrollRef = useRef<HTMLDivElement | null>(null);
  const grid = useRef<HTMLTableElement>(null);
  const notifyRange = useRef(onRangeSelected);
  useEffect(() => {
    notifyRange.current = onRangeSelected;
  }, [onRangeSelected]);

  useEffect(() => {
    if (sheetIdx >= activeData.sheets.length && activeData.sheets.length > 0) {
      setSheetIdx(activeData.sheets.length - 1);
    }
  }, [activeData.sheets.length, sheetIdx]);

  useEffect(() => {
    if (!edit.editingCell) return;
    const frame = requestAnimationFrame(() => {
      inlineInputRef.current?.focus();
      inlineInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [edit.editingCell]);

  useEffect(() => {
    const stopDrag = () => {
      if (!dragModeRef.current) return;
      dragModeRef.current = null;
      setDragMode(null);
    };
    window.addEventListener("mouseup", stopDrag);
    window.addEventListener("blur", stopDrag);
    return () => {
      window.removeEventListener("mouseup", stopDrag);
      window.removeEventListener("blur", stopDrag);
    };
  }, []);

  useEffect(() => {
    if (!target) return;
    const index = data.sheets.findIndex((item) => item.name === target.sheet);
    if (index < 0) return;
    const match = data.sheets[index];
    const r = target.row - 1 - (match.rowOffset ?? 0);
    const c = target.column - 1 - (match.columnOffset ?? 0);
    const text = match.rows[r]?.[c];
    if (text === undefined) return;
    setSheetIdx(index);
    setFilterText("");
    setSortCol(null);
    setSelMode("cells");
    setStartCell({ r, c });
    setEndCell({ r, c });
    const frame = requestAnimationFrame(() => {
      grid.current
        ?.querySelector('[data-row="' + r + '"][data-col="' + c + '"]')
        ?.scrollIntoView({ block: "center", inline: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [data, target]);

  const hasHeader = Boolean(sheet && !sheet.rowOffset && sheet.rows.length >= 2);
  const colCount = useMemo(
    () => (sheet ? sheet.rows.reduce((max, row) => Math.max(max, row.length), 0) : 0),
    [sheet]
  );

  const displayedRows = useMemo(() => {
    if (!sheet) return [] as Array<{ origRow: number; cells: string[] }>;
    const indexed = sheet.rows.map((cells, origRow) => ({
      origRow,
      cells:
        edit.editMode && sheet.numericRows
          ? cells.map((text, c) => String(sheet.numericRows?.[origRow]?.[c] ?? text))
          : cells,
    }));
    if (edit.editMode) return indexed;
    const q = filterText.trim().toLowerCase();
    const header = hasHeader ? indexed[0] : null;
    let body = hasHeader ? indexed.slice(1) : indexed;

    if (q) {
      body = body.filter(({ cells }) => cells.some((c) => c.toLowerCase().includes(q)));
    }
    if (sortCol !== null) {
      const factor = sortDir === "asc" ? 1 : -1;
      body = [...body].sort((a, b) => {
        const aValue = sheet.numericRows?.[a.origRow]?.[sortCol];
        const bValue = sheet.numericRows?.[b.origRow]?.[sortCol];
        if (aValue != null && bValue != null) return (aValue - bValue) * factor;
        const av = a.cells[sortCol] ?? "";
        const bv = b.cells[sortCol] ?? "";
        return naturalCollator.compare(av, bv) * factor;
      });
    }
    return header ? [header, ...body] : body;
  }, [sheet, edit.editMode, hasHeader, filterText, sortCol, sortDir]);

  const selection = useMemo(
    () =>
      computeSpreadsheetSelection(
        sheet,
        startCell,
        endCell,
        selMode,
        displayedRows,
        colCount,
        columnOffset,
        rowOffset
      ),
    [sheet, startCell, endCell, selMode, displayedRows, colCount, columnOffset, rowOffset]
  );

  useEffect(() => {
    if (dragMode) return;
    notifyRange.current(
      !edit.editMode && selection
        ? {
            range: selection.range,
            sourceRange: selection.sourceRange,
            selectedRows: selection.selectedRows,
            previewText: selection.previewText,
          }
        : null
    );
  }, [selection, dragMode, edit.editMode]);

  const activeCellValue = useMemo(() => {
    if (!selection) return "";
    return displayedRows[selection.r1]?.cells[selection.c1] ?? "";
  }, [displayedRows, selection]);

  const activeCellRefLabel = useMemo(() => {
    if (!selection) return "";
    const absRow = (displayedRows[selection.r1]?.origRow ?? selection.r1) + rowOffset + 1;
    return `${colIndexToLetter(selection.c1 + columnOffset)}${absRow}`;
  }, [columnOffset, displayedRows, rowOffset, selection]);

  const formula = useSpreadsheetFormulaSession({
    edit,
    sheet,
    displayedRows,
    selection,
    colCount,
    sheetIdx,
    activeCellValue,
    activeCellRefLabel,
    onSelectCell: handleSelectCell,
    onDirtyChange,
    onBack,
  });

  const handleOpenReadFilter = useCallback(() => {
    setFilterExpanded(true);
    window.requestAnimationFrame(() => filterInputRef.current?.focus());
  }, []);

  const kb = useSpreadsheetKeyboard({
    editMode: edit.editMode,
    sheet,
    displayedRows,
    colCount,
    selection,
    startCell,
    endCell,
    editingCell: edit.editingCell,
    activeCellValue,
    rowOffset,
    columnOffset,
    gridRef: grid,
    onSelectRange: handleSelectRange,
    onSelectCell: handleSelectCell,
    onStartInlineEdit: edit.startInlineEdit,
    onPushOpsBatch: edit.pushOpsBatch,
    onCommitPending: formula.commitPendingEditsBeforeNavigation,
    onUndo: () => {
      formula.clearPendingFormulaTarget();
      edit.handleUndo();
    },
    onRedo: () => {
      formula.clearPendingFormulaTarget();
      edit.handleRedo();
    },
    onSave: () => formula.handleSave(false),
    onOpenReadFilter: handleOpenReadFilter,
  });

  function beginCellSelection(dispRow: number, c: number, shiftKey: boolean) {
    setSuppressInitialEditFloat(false);
    if (shiftKey && startCell) {
      setSelMode("cells");
      setEndCell({ r: dispRow, c });
      return;
    }
    setSelMode("cells");
    setStartCell({ r: dispRow, c });
    setEndCell({ r: dispRow, c });
    dragModeRef.current = "cells";
    setDragMode("cells");
  }

  function beginRowSelection(dispRow: number, shiftKey: boolean) {
    setSuppressInitialEditFloat(false);
    const maxC = Math.max(0, colCount - 1);
    if (shiftKey && startCell) {
      setSelMode("rows");
      setStartCell({ r: startCell.r, c: 0 });
      setEndCell({ r: dispRow, c: maxC });
      return;
    }
    setSelMode("rows");
    setStartCell({ r: dispRow, c: 0 });
    setEndCell({ r: dispRow, c: maxC });
    dragModeRef.current = "rows";
    setDragMode("rows");
  }

  function beginColSelection(c: number, shiftKey: boolean) {
    setSuppressInitialEditFloat(false);
    const maxR = Math.max(0, displayedRows.length - 1);
    if (shiftKey && startCell) {
      setSelMode("cols");
      setStartCell({ r: 0, c: startCell.c });
      setEndCell({ r: maxR, c });
      return;
    }
    setSelMode("cols");
    setStartCell({ r: 0, c });
    setEndCell({ r: maxR, c });
    dragModeRef.current = "cols";
    setDragMode("cols");
  }

  function selectAllDisplayed() {
    if (displayedRows.length === 0 || colCount === 0) return;
    if (selMode === "all" && startCell) {
      clearSelection();
      return;
    }
    setSelMode("all");
    setStartCell({ r: 0, c: 0 });
    setEndCell({ r: displayedRows.length - 1, c: colCount - 1 });
  }

  function extendDragSelection(dispRow: number, c: number) {
    const active = dragModeRef.current;
    if (!active) return;
    if (active === "cells") {
      setEndCell({ r: dispRow, c });
    } else if (active === "rows") {
      setEndCell({ r: dispRow, c: Math.max(0, colCount - 1) });
    } else if (active === "cols") {
      setEndCell({ r: Math.max(0, displayedRows.length - 1), c });
    }
  }

  function clearSelection() {
    setSelMode("cells");
    setStartCell(null);
    setEndCell(null);
    dragModeRef.current = null;
    setDragMode(null);
  }

  function toggleColumnSort(colIdx: number) {
    if (sortCol !== colIdx) {
      setSortCol(colIdx);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
      setSortDir("asc");
    }
  }

  const displayName = fileName || relativePath.split(/[\\/]/).pop() || relativePath;
  const showCollapsedFilter = compact && !filterExpanded && !filterText.trim();

  useEffect(() => {
    const isEditing = Boolean(edit.editingCell);
    if (wasInlineEditingRef.current && !isEditing && edit.editMode) {
      const active = document.activeElement;
      if (!active || active === document.body || !sheetWrapRef.current?.contains(active)) {
        sheetWrapRef.current?.focus({ preventScroll: true });
      }
    }
    wasInlineEditingRef.current = isEditing;
  }, [edit.editingCell, edit.editMode]);

  if (!sheet) {
    return <div className="sheet-empty">{t("cm.sheet.emptyFile")}</div>;
  }

  const matchedBodyRows = Math.max(0, displayedRows.length - (hasHeader ? 1 : 0));
  const totalBodyRows = Math.max(0, sheet.totalRows - (hasHeader ? 1 : 0));

  const toolbarItems: ToolbarActionItem[] = [
    ...(edit.editMode ? [] : (extraToolbarItems ?? [])),
    ...(!edit.editMode && onAskHere
      ? [
          {
            id: "ask-here",
            label: t("cm.sheet.askHere"),
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 10,
            onSelect: onAskHere,
          },
        ]
      : []),
    ...(edit.editMode
      ? [
          {
            id: "xlsx-save-copy",
            label: t("sf.officeEdit.saveAsCopy"),
            icon: <Copy size={14} />,
            menuOnly: true,
            disabled: edit.saving || formula.totalUnsavedCount === 0,
            onSelect: () => formula.handleSave(true),
          },
          {
            id: "xlsx-exit-edit",
            label:
              formula.totalUnsavedCount > 0 ? t("sf.officeEdit.cancelDiscard") : t("sf.officeEdit.cancel"),
            icon: <X size={14} />,
            display: "pill" as const,
            priority: 8,
            disabled: edit.saving,
            onSelect: formula.handleRequestExitEdit,
          },
        ]
      : []),
  ];

  const primaryAction = edit.canEditXlsx ? (
    edit.editMode ? (
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-primary"
        disabled={edit.saving || formula.totalUnsavedCount === 0}
        title={t("sf.officeEdit.saveTitle")}
        onClick={() => formula.handleSave(false)}
      >
        {edit.saving ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
        <span>{edit.saving ? t("sf.officeEdit.saving") : t("sf.officeEdit.save")}</span>
      </button>
    ) : (
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-primary"
        title={t("sf.officeEdit.editTitle")}
        onClick={edit.enterEditMode}
      >
        <Edit3 size={14} />
        <span>{t("sf.officeEdit.edit")}</span>
      </button>
    )
  ) : undefined;

  return (
    <div
      ref={sheetWrapRef}
      className={`sheet-wrap${compact ? " compact" : ""}`}
      tabIndex={-1}
      onKeyDown={kb.handleKeyDown}
      onPaste={kb.handlePaste}
    >
      <header
        className="editor-header office-single-header"
        role="toolbar"
        aria-label={t("cm.sheet.toolbarAria")}
      >
        <div className="editor-header-start">
          {onBack && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={t("cm.sheet.backToFiles")}
              aria-label={t("cm.sheet.backToFiles")}
              onClick={() => void formula.handleRequestBack()}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={relativePath}>
            <FileSpreadsheet size={14} />
            <strong>{displayName}</strong>
            {edit.editMode && formula.totalUnsavedCount > 0 ? (
              <>
                <span className={editStyles.dirtyDot} aria-hidden="true" />
                <span className={editStyles.dirtyCount}>{formula.totalUnsavedCount}</span>
              </>
            ) : edit.savedNotice && !edit.editMode ? (
              <span className={editStyles.savedInlineChip}>
                <Check size={12} />
                <span>{t("sf.officeEdit.saved")}</span>
              </span>
            ) : (
              <span className="vl-capsule-count">
                {sheet.totalRows} × {sheet.totalCols}
              </span>
            )}
          </span>
          <span className="vl-right-header-meta">
            <FileSpreadsheet size={13} />
            <span>
              {sheet.totalRows} × {sheet.totalCols}
            </span>
          </span>
          {isLegacyXlsExt(filePath) && (
            <span className={extraStyles.legacyReadOnlyTag}>{t("sf.sheet.legacyReadOnly")}</span>
          )}
        </div>

        {edit.editMode && (
          <SpreadsheetTopTools
            canUndo={edit.canUndo}
            canRedo={edit.canRedo}
            canDeleteRow={Boolean(selection && sheet.totalRows > 1)}
            canDeleteCol={Boolean(selection && sheet.totalCols > 1)}
            findOpen={kb.editFindOpen}
            saving={edit.saving}
            onUndo={() => {
              formula.clearPendingFormulaTarget();
              edit.handleUndo();
            }}
            onRedo={() => {
              formula.clearPendingFormulaTarget();
              edit.handleRedo();
            }}
            onToggleFind={kb.toggleEditFind}
            onInsertRow={() => {
              formula.commitPendingEditsBeforeNavigation();
              edit.insertRow(sheet, displayedRows, selection);
            }}
            onDeleteRow={() => {
              formula.commitPendingEditsBeforeNavigation();
              edit.deleteSelectedRows(sheet, displayedRows, selection);
            }}
            onInsertCol={() => {
              formula.commitPendingEditsBeforeNavigation();
              edit.insertCol(sheet, selection);
            }}
            onDeleteCol={() => {
              formula.commitPendingEditsBeforeNavigation();
              edit.deleteSelectedCols(sheet, selection);
            }}
          />
        )}

        <div className="editor-header-actions">
          {!edit.editMode &&
            (showCollapsedFilter ? (
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                title={t("cm.sheet.filterRows")}
                aria-label={t("cm.sheet.filterRows")}
                onClick={() => {
                  setFilterExpanded(true);
                  window.requestAnimationFrame(() => filterInputRef.current?.focus());
                }}
              >
                <Search size={14} />
              </button>
            ) : (
              <div className="vl-capsule-search sheet-header-search">
                <Search size={14} className="vl-capsule-search-icon" aria-hidden="true" />
                <input
                  ref={filterInputRef}
                  type="search"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder={t("cm.sheet.filterPlaceholder")}
                  aria-label={t("cm.sheet.filterRows")}
                  onBlur={() => {
                    if (!filterText.trim()) setFilterExpanded(false);
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setFilterText("");
                      setFilterExpanded(false);
                    }
                  }}
                />
                {(filterText || (compact && filterExpanded)) && (
                  <button
                    type="button"
                    className="vl-capsule-search-clear"
                    title={filterText ? t("cm.menu.clearFilter") : t("cm.sheet.collapseFilter")}
                    aria-label={filterText ? t("cm.menu.clearFilter") : t("cm.sheet.collapseFilter")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setFilterText("");
                      setFilterExpanded(false);
                    }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            ))}

          <ResponsiveToolbarActions
            items={toolbarItems}
            primary={primaryAction}
            menuLabel={t("cm.sheet.moreActions")}
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

      {edit.editMode && (
        <SpreadsheetFormulaStrip
          compact={compact}
          formulaInputRef={formula.formulaInputRef}
          cellRefLabel={activeCellRefLabel}
          formulaValue={formula.formulaDraft}
          canCommitCell={Boolean(selection)}
          saving={edit.saving}
          saveError=""
          onChangeFormula={formula.handleFormulaChange}
          onCommitFormula={formula.handleFormulaCommit}
          onRevertFormula={formula.handleFormulaRevert}
          onClearError={() => edit.setSaveError("")}
        />
      )}

      <div className={editStyles.editorStageHost}>
        {edit.editMode && kb.editFindOpen && (
          <OfficeFindReplaceBar
            compact={compact}
            query={kb.editFindQuery}
            onQueryChange={kb.setEditFindQuery}
            matchCount={kb.editFindCount}
            activeMatchIdx={kb.editFindIdx}
            onPrev={kb.prevEditFindHit}
            onNext={kb.nextEditFindHit}
            onClose={() => kb.setEditFindOpen(false)}
            showReplace={false}
            focusNonce={kb.editFindFocusNonce}
          />
        )}

        {edit.editMode && edit.saveError && (
          <div className={editStyles.editErrorBanner} role="alert">
            <span>{edit.saveError}</span>
            <button
              type="button"
              className="icon-btn-sm"
              aria-label={t("sf.officeEdit.cancel")}
              onClick={() => edit.setSaveError("")}
            >
              <X size={13} />
            </button>
          </div>
        )}

        <div className="sheet-scroll" ref={sheetScrollRef}>
          <SpreadsheetGridTable
            gridRef={grid}
            inlineInputRef={inlineInputRef}
            sheet={sheet}
            displayedRows={displayedRows}
            colCount={colCount}
            rowOffset={rowOffset}
            columnOffset={columnOffset}
            selMode={selMode}
            selection={selection}
            dragMode={dragMode}
            sortCol={sortCol}
            sortDir={sortDir}
            editMode={edit.editMode}
            editingCell={edit.editingCell}
            cellDraft={edit.cellDraft}
            dirtySet={edit.dirtySet}
            activeSearchHitKey={kb.activeSearchHitKey}
            onCellDraftChange={edit.setCellDraft}
            onSyncFormulaDraft={formula.syncFormulaDraft}
            onCommitPending={formula.commitPendingEditsBeforeNavigation}
            onSelectAll={selectAllDisplayed}
            onBeginColSelection={beginColSelection}
            onBeginRowSelection={beginRowSelection}
            onBeginCellSelection={beginCellSelection}
            onExtendDragSelection={extendDragSelection}
            onToggleColumnSort={toggleColumnSort}
            onStartInlineEdit={edit.startInlineEdit}
            onCancelInlineEdit={edit.cancelInlineEdit}
            onCommitCellEdit={edit.commitCellEdit}
          />
        </div>
      </div>

      {selection && !dragMode && !edit.editingCell && !suppressInitialEditFloat && (
        <SpreadsheetFloatingSelection
          sheetScrollRef={sheetScrollRef}
          gridRef={grid}
          sheetIdx={sheetIdx}
          relativePath={relativePath}
          resolvedAskLabel={resolvedAskLabel}
          editMode={edit.editMode}
          saving={edit.saving}
          selection={selection}
          onEditCell={
            edit.editMode
              ? () => {
                  formula.commitPendingEditsBeforeNavigation();
                  edit.startInlineEdit(selection.r1, selection.c1, activeCellValue);
                }
              : undefined
          }
          onInsertRow={
            edit.editMode
              ? () => {
                  formula.commitPendingEditsBeforeNavigation();
                  edit.insertRow(sheet, displayedRows, selection);
                }
              : undefined
          }
          onAskAiForRange={onAskAiForRange}
          onAskAiScoped={onAskAiScoped}
          onClearSelection={clearSelection}
        />
      )}

      <SpreadsheetFooter
        sheets={activeData.sheets}
        sheet={sheet}
        sheetIdx={sheetIdx}
        rowOffset={rowOffset}
        columnOffset={columnOffset}
        filterText={filterText}
        matchedBodyRows={matchedBodyRows}
        totalBodyRows={totalBodyRows}
        editMode={edit.editMode}
        supportsSheets={edit.supportsSheets}
        saving={edit.saving}
        pagingBusy={pagingBusy}
        pagingError={pagingError}
        onSelectSheet={(idx) => {
          formula.commitPendingEditsBeforeNavigation();
          edit.cancelInlineEdit();
          setSheetIdx(idx);
          clearSelection();
          setSortCol(null);
          setFilterText("");
        }}
        onAddSheet={(name) => {
          formula.commitPendingEditsBeforeNavigation();
          edit.addSheet(name);
        }}
        onRenameSheet={(nextName) => {
          formula.commitPendingEditsBeforeNavigation();
          edit.renameSheet(sheet.name, nextName);
        }}
        onDeleteSheet={(name) => {
          formula.commitPendingEditsBeforeNavigation();
          edit.deleteSheet(name);
        }}
        onLoadWindow={onLoadWindow}
      />
    </div>
  );
}
