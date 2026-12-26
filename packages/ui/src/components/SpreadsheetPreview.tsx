import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  Check,
  Edit3,
  FileSpreadsheet,
  Loader2,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SpreadsheetPreviewData, SpreadsheetSearchLocation } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { colIndexToLetter, computeSpreadsheetSelection } from "./SpreadsheetEditHelpers.js";
import { SpreadsheetFormulaStrip, SpreadsheetTopTools } from "./SpreadsheetEditorBar.js";
import { SpreadsheetFloatingSelection, SpreadsheetFooter } from "./SpreadsheetFooter.js";
import { useSpreadsheetEdit, useSpreadsheetFormulaSession } from "./UseSpreadsheetEdit.js";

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
  onRangeSelected: (anchor: { range: string; previewText: string } | null) => void;
  onAskAiForRange: (promptText: string) => void;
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
      readWindow ? readWindow(target) : window.veloom.files.readSpreadsheet(filePath, projectRoot, target)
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
        : window.veloom.files.readSpreadsheet(filePath, projectRoot, location));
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
  const inlineInputRef = useRef<HTMLInputElement>(null);

  const handlePrepareEnterEdit = useCallback(() => {
    setFilterText("");
    setFilterExpanded(false);
    setSortCol(null);
  }, []);

  const handleSelectCell = useCallback((r: number, c: number) => {
    setSelMode("cells");
    setStartCell({ r, c });
    setEndCell({ r, c });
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
    const indexed = sheet.rows.map((cells, origRow) => ({ origRow, cells }));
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
      !edit.editMode && selection ? { range: selection.range, previewText: selection.previewText } : null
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

  function beginCellSelection(dispRow: number, c: number, shiftKey: boolean) {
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
        onClick={formula.handleSave}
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
      className={`sheet-wrap${compact ? " compact" : ""}`}
      tabIndex={edit.editMode ? -1 : undefined}
      onKeyDown={(e) => {
        if (!edit.editMode || isImeComposing(e)) return;
        const mod = e.metaKey || e.ctrlKey;
        const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const targetEl = e.target instanceof HTMLElement ? e.target : null;
        const isEditableField = (el: HTMLElement | null) =>
          Boolean(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable));
        const inTextField = isEditableField(activeEl) || isEditableField(targetEl);
        if (mod && e.key.toLowerCase() === "s") {
          e.preventDefault();
          formula.handleSave();
          return;
        }
        if (mod && e.key.toLowerCase() === "z" && !edit.editingCell && !inTextField) {
          e.preventDefault();
          formula.clearPendingFormulaTarget();
          if (e.shiftKey) edit.handleRedo();
          else edit.handleUndo();
          return;
        }
        if (!edit.editingCell && selection && (e.key === "Enter" || e.key === "F2") && !inTextField) {
          e.preventDefault();
          edit.startInlineEdit(selection.r1, selection.c1, activeCellValue);
        }
      }}
    >
      <header className="editor-header office-single-header" aria-label={t("cm.sheet.toolbarAria")}>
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
        </div>

        {edit.editMode && (
          <SpreadsheetTopTools
            canUndo={edit.canUndo}
            canRedo={edit.canRedo}
            canDeleteRow={Boolean(selection && sheet.totalRows > 1)}
            saving={edit.saving}
            onUndo={() => {
              formula.clearPendingFormulaTarget();
              edit.handleUndo();
            }}
            onRedo={() => {
              formula.clearPendingFormulaTarget();
              edit.handleRedo();
            }}
            onInsertRow={() => {
              formula.commitPendingEditsBeforeNavigation();
              edit.insertRow(sheet, displayedRows, selection);
            }}
            onDeleteRow={() => {
              formula.commitPendingEditsBeforeNavigation();
              edit.deleteSelectedRows(sheet, displayedRows, selection);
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
          saveError={edit.saveError}
          onChangeFormula={formula.handleFormulaChange}
          onCommitFormula={formula.handleFormulaCommit}
          onRevertFormula={formula.handleFormulaRevert}
          onClearError={() => edit.setSaveError("")}
        />
      )}

      <div className="sheet-scroll" ref={sheetScrollRef}>
        <table className={`sheet-table${dragMode ? " is-dragging" : ""}`} ref={grid}>
          <thead>
            <tr>
              <th
                className={`sheet-corner${selMode === "all" && selection ? " is-in-selection" : ""}`}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  formula.commitPendingEditsBeforeNavigation();
                  selectAllDisplayed();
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
                      formula.commitPendingEditsBeforeNavigation();
                      beginColSelection(c, e.shiftKey);
                    }}
                    onMouseEnter={() => extendDragSelection(Math.max(0, displayedRows.length - 1), c)}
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
                          toggleColumnSort(c);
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
                      formula.commitPendingEditsBeforeNavigation();
                      beginRowSelection(dispRow, e.shiftKey);
                    }}
                    onMouseEnter={() => extendDragSelection(dispRow, Math.max(0, colCount - 1))}
                  >
                    {origRow + rowOffset + 1}
                  </td>
                  {Array.from({ length: colCount }).map((_, c) => {
                    const cell = cells[c] ?? "";
                    const isEditingThis =
                      edit.editMode && edit.editingCell?.r === dispRow && edit.editingCell?.c === c;
                    const cellRefKey = `${sheet.name}!${colIndexToLetter(c + columnOffset)}${origRow + rowOffset + 1}`;
                    const isDirty = edit.editMode && edit.dirtySet.has(cellRefKey);
                    const isSelected = Boolean(
                      selection &&
                        dispRow >= selection.r1 &&
                        dispRow <= selection.r2 &&
                        c >= selection.c1 &&
                        c <= selection.c2
                    );
                    const cellClasses = [
                      "sheet-cell",
                      isSelected ? "selected" : "",
                      isSelected && !isEditingThis && dispRow === selection!.r1 ? "sel-top" : "",
                      isSelected && !isEditingThis && dispRow === selection!.r2 ? "sel-bottom" : "",
                      isSelected && !isEditingThis && c === selection!.c1 ? "sel-left" : "",
                      isSelected && !isEditingThis && c === selection!.c2 ? "sel-right" : "",
                      isDirty ? editStyles.cellDirty : "",
                      isEditingThis ? editStyles.cellEditing : "",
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
                          formula.commitPendingEditsBeforeNavigation();
                          beginCellSelection(dispRow, c, e.shiftKey);
                        }}
                        onDoubleClick={() => {
                          if (!edit.editMode) return;
                          formula.commitPendingEditsBeforeNavigation();
                          edit.startInlineEdit(dispRow, c, cell);
                        }}
                        onMouseEnter={() => extendDragSelection(dispRow, c)}
                        title={cell}
                      >
                        {isEditingThis ? (
                          <input
                            ref={inlineInputRef}
                            type="text"
                            className={editStyles.inlineCellEditor}
                            value={edit.cellDraft}
                            onChange={(e) => {
                              edit.setCellDraft(e.target.value);
                              formula.syncFormulaDraft(e.target.value);
                            }}
                            onBlur={() =>
                              edit.commitCellEdit(
                                sheet,
                                displayedRows,
                                dispRow,
                                c,
                                edit.cellDraft,
                                "none",
                                colCount
                              )
                            }
                            onKeyDown={(e) => {
                              if (isImeComposing(e)) return;
                              if (e.key === "Enter") {
                                e.preventDefault();
                                edit.commitCellEdit(
                                  sheet,
                                  displayedRows,
                                  dispRow,
                                  c,
                                  edit.cellDraft,
                                  "down",
                                  colCount
                                );
                              } else if (e.key === "Tab") {
                                e.preventDefault();
                                edit.commitCellEdit(
                                  sheet,
                                  displayedRows,
                                  dispRow,
                                  c,
                                  edit.cellDraft,
                                  "right",
                                  colCount
                                );
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                edit.cancelInlineEdit();
                                formula.syncFormulaDraft(cell);
                              }
                            }}
                          />
                        ) : (
                          cell
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {selection && !dragMode && !edit.editingCell && (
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
        onLoadWindow={onLoadWindow}
      />
    </div>
  );
}
