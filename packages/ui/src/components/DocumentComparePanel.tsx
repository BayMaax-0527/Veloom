import type { FileEntry } from "@veloom/shared";
import { isPathWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  FileDiff,
  Loader2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import styles from "./DocumentCompare.module.css";
import {
  clearCompareEventState,
  compareDocumentsSafe,
  type DocumentCompareResult,
  type DocumentCompareSheetAlignMode,
  type DocumentCompareSheetDiff,
  type DocumentCompareTextHunk,
  type DocumentCompareWordSpan,
  getLastCompareRequest,
  isComparableDocumentExt,
  subscribeDocumentCompare,
} from "./DocumentCompareEvents.js";
import { useFloatingToast } from "./FloatingToast.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

export interface DocumentComparePanelProps {
  projectRoot: string | null;
  active: boolean;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendToChat?: (prompt: string) => void | boolean | Promise<void | boolean>;
  initialBasePath?: string;
  initialTargetPath?: string;
  initialFiles?: FileEntry[];
}

function extractDroppedWorkspacePath(dt: DataTransfer, projectRoot: string | null): string | null {
  const candidates = [dt.getData("application/x-veloom-file-path"), dt.getData("text/plain")];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!projectRoot || isPathWithinRoot(trimmed, projectRoot)) {
      return trimmed;
    }
  }
  return null;
}

function renderWordSpans(
  spans: readonly DocumentCompareWordSpan[],
  side: "combined" | "base" | "target"
): React.ReactNode {
  return spans.map((span, idx) => {
    if (side === "base" && span.kind === "added") return null;
    if (side === "target" && span.kind === "removed") return null;
    if (span.kind === "added") {
      return (
        <ins key={idx} className={styles.wordAdded}>
          {span.value}
        </ins>
      );
    }
    if (span.kind === "removed") {
      return (
        <del key={idx} className={styles.wordRemoved}>
          {span.value}
        </del>
      );
    }
    return <span key={idx}>{span.value}</span>;
  });
}

function renderHunkInline(hunk: DocumentCompareTextHunk): React.ReactNode {
  if (hunk.wordDiff && hunk.wordDiff.length > 0) {
    return renderWordSpans(hunk.wordDiff, "combined");
  }
  if (hunk.kind === "added") {
    return <ins className={styles.wordAdded}>{hunk.targetText}</ins>;
  }
  if (hunk.kind === "removed") {
    return <del className={styles.wordRemoved}>{hunk.baseText}</del>;
  }
  return (
    <>
      {hunk.baseText && <del className={styles.wordRemoved}>{hunk.baseText}</del>}
      {hunk.baseText && hunk.targetText ? " " : ""}
      {hunk.targetText && <ins className={styles.wordAdded}>{hunk.targetText}</ins>}
    </>
  );
}

export function DocumentComparePanel({
  projectRoot,
  active,
  onRegisterSendAction,
  onSendToChat,
  initialBasePath,
  initialTargetPath,
  initialFiles,
}: DocumentComparePanelProps) {
  const { t } = useT();
  const toast = useFloatingToast();
  const [files, setFiles] = useState<FileEntry[]>(initialFiles ?? []);
  const [basePath, setBasePath] = useState<string>(() => {
    if (initialBasePath) return initialBasePath;
    const last = getLastCompareRequest();
    if (last && (!projectRoot || isPathWithinRoot(last.basePath, projectRoot))) {
      return last.basePath;
    }
    return "";
  });
  const [targetPath, setTargetPath] = useState<string>(() => {
    if (initialTargetPath) return initialTargetPath;
    const last = getLastCompareRequest();
    if (last?.targetPath && (!projectRoot || isPathWithinRoot(last.targetPath, projectRoot))) {
      return last.targetPath;
    }
    return "";
  });
  const [viewMode, setViewMode] = useState<"changes_only" | "side_by_side">("changes_only");
  const [sheetAlignMode, setSheetAlignMode] = useState<DocumentCompareSheetAlignMode>("coordinate");
  const [comparing, setComparing] = useState(false);
  const [result, setResult] = useState<DocumentCompareResult | null>(null);
  const [dropSlot, setDropSlot] = useState<"base" | "target" | null>(null);
  const compareSeqRef = useRef(0);
  const prevRootRef = useRef(projectRoot);

  // Reset state when switching projects
  useEffect(() => {
    if (prevRootRef.current === projectRoot) return;
    prevRootRef.current = projectRoot;
    compareSeqRef.current += 1;
    clearCompareEventState();
    setBasePath("");
    setTargetPath("");
    setResult(null);
    setComparing(false);
    if (!initialFiles) setFiles([]);
  }, [projectRoot, initialFiles]);

  // Load workspace comparable files
  useEffect(() => {
    if (initialFiles) {
      setFiles(initialFiles.filter((f) => !f.isDirectory && isComparableDocumentExt(f.ext || f.name)));
      return;
    }
    if (!projectRoot || !active) return;
    let cancelled = false;
    const listFn = tryGetVeloomClient()?.files?.listProjectFiles;
    if (typeof listFn !== "function") return;
    void listFn(projectRoot)
      .then((entries) => {
        if (cancelled) return;
        const comparable = entries
          .filter((entry) => !entry.isDirectory && isComparableDocumentExt(entry.ext || entry.name))
          .sort((a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true }));
        setFiles(comparable);
      })
      .catch(() => {
        if (!cancelled) setFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectRoot, active, initialFiles]);

  // Listen for right-click compare triggers from WorkspaceFileTree / SpaceViewCatalog
  useEffect(() => {
    return subscribeDocumentCompare((req) => {
      if (projectRoot && !isPathWithinRoot(req.basePath, projectRoot)) return;
      setBasePath(req.basePath);
      if (req.targetPath && (!projectRoot || isPathWithinRoot(req.targetPath, projectRoot))) {
        setTargetPath(req.targetPath);
      }
    });
  }, [projectRoot]);

  const sameFileSelected = Boolean(basePath && targetPath && sameWorkspacePath(basePath, targetPath));
  const canCompare = Boolean(projectRoot && basePath && targetPath && !sameFileSelected);

  const runCompare = useCallback(
    async (nextBase: string, nextTarget: string, align: DocumentCompareSheetAlignMode) => {
      if (!projectRoot || !nextBase || !nextTarget || sameWorkspacePath(nextBase, nextTarget)) {
        return;
      }
      const seq = ++compareSeqRef.current;
      setComparing(true);
      try {
        const res = await compareDocumentsSafe({
          projectRoot,
          basePath: nextBase,
          targetPath: nextTarget,
          sheetAlignMode: align,
        });
        if (compareSeqRef.current !== seq) return;
        setResult(res);
      } catch (err) {
        if (compareSeqRef.current !== seq) return;
        setResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (compareSeqRef.current === seq) setComparing(false);
      }
    },
    [projectRoot]
  );

  // Auto-run comparison whenever both valid files or align mode change
  useEffect(() => {
    if (!canCompare) {
      compareSeqRef.current += 1;
      setComparing(false);
      setResult(null);
      return;
    }
    void runCompare(basePath, targetPath, sheetAlignMode);
  }, [canCompare, basePath, targetPath, sheetAlignMode, runCompare]);

  const handleSendReviewToAi = useCallback(async (): Promise<boolean> => {
    if (!onSendToChat || !result?.ok || !result.aiReviewPrompt) return false;
    const sent = await onSendToChat(result.aiReviewPrompt);
    if (sent !== false) {
      toast.show(t("dr.compare.sentToAi"));
      return true;
    }
    return false;
  }, [onSendToChat, result, toast, t]);

  // Register unified left-edge Send-to-AI action when diff result has an AI review prompt
  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && onSendToChat && result?.ok && result.aiReviewPrompt) {
      onRegisterSendAction(handleSendReviewToAi);
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, onRegisterSendAction, onSendToChat, result, handleSendReviewToAi]);

  const handleSwap = () => {
    if (!basePath && !targetPath) return;
    const prevBase = basePath;
    const prevTarget = targetPath;
    setBasePath(prevTarget);
    setTargetPath(prevBase);
  };

  const handleDropOnSlot = (slot: "base" | "target", event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDropSlot(null);
    const dropped = extractDroppedWorkspacePath(event.dataTransfer, projectRoot);
    if (!dropped || !isComparableDocumentExt(dropped)) return;
    if (slot === "base") setBasePath(dropped);
    else setTargetPath(dropped);
  };

  const pickerOptions = useMemo(() => {
    const known = new Set(files.map((f) => f.path));
    const extra: Array<{ path: string; label: string }> = [];
    for (const p of [basePath, targetPath]) {
      if (p && !known.has(p)) {
        known.add(p);
        extra.push({ path: p, label: p.split(/[\\/]/).pop() || p });
      }
    }
    return [...extra, ...files.map((f) => ({ path: f.path, label: f.relativePath || f.name }))];
  }, [files, basePath, targetPath]);

  const sheetStatusLabel = (sheet: DocumentCompareSheetDiff): string => {
    if (sheet.status === "added") return t("dr.compare.sheetAdded");
    if (sheet.status === "removed") return t("dr.compare.sheetRemoved");
    if (sheet.status === "modified") {
      return t("dr.compare.sheetModified", { count: sheet.changedCells.length });
    }
    return t("dr.compare.sheetUnchanged");
  };

  return (
    <div className={styles.compareRoot} data-testid="document-compare-panel">
      <div className={styles.pickerBar}>
        <div className={styles.pickerGrid}>
          <div
            className={`${styles.pickerSlot}${dropSlot === "base" ? ` ${styles.pickerSlotDropActive}` : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDropSlot("base");
            }}
            onDragLeave={() => setDropSlot((prev) => (prev === "base" ? null : prev))}
            onDrop={(e) => handleDropOnSlot("base", e)}
          >
            <label className={styles.pickerLabel} htmlFor="vl-compare-base">
              {t("dr.compare.baseLabel")}
            </label>
            <select
              id="vl-compare-base"
              data-testid="compare-base-select"
              className={styles.pickerSelect}
              value={basePath}
              onChange={(e) => setBasePath(e.target.value)}
            >
              <option value="">{t("dr.compare.selectPlaceholder")}</option>
              {pickerOptions.map((opt) => (
                <option key={`base:${opt.path}`} value={opt.path}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className={styles.swapBtn}
            data-testid="compare-swap-btn"
            title={t("dr.compare.swapBtn")}
            aria-label={t("dr.compare.swapBtn")}
            disabled={!basePath && !targetPath}
            onClick={handleSwap}
          >
            <ArrowLeftRight size={14} aria-hidden="true" />
          </button>

          <div
            className={`${styles.pickerSlot}${dropSlot === "target" ? ` ${styles.pickerSlotDropActive}` : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDropSlot("target");
            }}
            onDragLeave={() => setDropSlot((prev) => (prev === "target" ? null : prev))}
            onDrop={(e) => handleDropOnSlot("target", e)}
          >
            <label className={styles.pickerLabel} htmlFor="vl-compare-target">
              {t("dr.compare.targetLabel")}
            </label>
            <select
              id="vl-compare-target"
              data-testid="compare-target-select"
              className={styles.pickerSelect}
              value={targetPath}
              onChange={(e) => setTargetPath(e.target.value)}
            >
              <option value="">{t("dr.compare.selectPlaceholder")}</option>
              {pickerOptions.map((opt) => (
                <option key={`target:${opt.path}`} value={opt.path}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className={styles.controlsRow}>
          <div className={styles.controlsLeft}>
            {result?.ok && result.summary && !result.summary.identical && (
              <span className={styles.statsPill} data-testid="compare-stats-pill">
                {t("dr.compare.statsSummary", {
                  total: result.summary.totalChanges,
                  added: result.summary.addedCount,
                  removed: result.summary.removedCount,
                  modified: result.summary.modifiedCount,
                  ms: result.summary.elapsedMs,
                })}
              </span>
            )}
            {result?.ok && result.kind === "text" && !result.summary?.identical && (
              <ViewFilterStrip
                ariaLabel={t("dr.compare.viewModeAria")}
                items={[
                  {
                    id: "changes_only",
                    label: t("dr.compare.viewChangesOnly"),
                    active: viewMode === "changes_only",
                    onSelect: () => setViewMode("changes_only"),
                  },
                  {
                    id: "side_by_side",
                    label: t("dr.compare.viewSideBySide"),
                    active: viewMode === "side_by_side",
                    onSelect: () => setViewMode("side_by_side"),
                  },
                ]}
              />
            )}
            {result?.ok && result.kind === "spreadsheet" && (
              <ViewFilterStrip
                ariaLabel={t("dr.compare.alignModeAria")}
                items={[
                  {
                    id: "coordinate",
                    label: t("dr.compare.alignCoordinate"),
                    active: sheetAlignMode === "coordinate",
                    onSelect: () => setSheetAlignMode("coordinate"),
                  },
                  {
                    id: "first_column_key",
                    label: t("dr.compare.alignFirstCol"),
                    active: sheetAlignMode === "first_column_key",
                    onSelect: () => setSheetAlignMode("first_column_key"),
                  },
                ]}
              />
            )}
          </div>

          <div className={styles.controlsRight}>
            <button
              type="button"
              className={styles.runBtn}
              data-testid="compare-run-btn"
              disabled={!canCompare || comparing}
              onClick={() => void runCompare(basePath, targetPath, sheetAlignMode)}
            >
              <RefreshCw size={12} className={comparing ? "spin" : undefined} aria-hidden="true" />
              <span>{t("dr.compare.runBtn")}</span>
            </button>

            {onSendToChat && result?.ok && result.aiReviewPrompt && (
              <button
                type="button"
                className={styles.aiReviewBtn}
                data-testid="compare-ask-ai-btn"
                onClick={() => void handleSendReviewToAi()}
              >
                <Sparkles size={13} aria-hidden="true" />
                <span>{t("dr.compare.askAiReview")}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      <div className={styles.bodyScroll}>
        {comparing ? (
          <div className={styles.stateBox} role="status">
            <Loader2 size={18} className="spin" aria-hidden="true" />
            <span>{t("dr.compare.comparing")}</span>
          </div>
        ) : sameFileSelected ? (
          <div className={styles.stateBox}>
            <FileDiff size={22} aria-hidden="true" />
            <span>{t("dr.compare.sameFileHint")}</span>
          </div>
        ) : !basePath || !targetPath ? (
          <div className={styles.stateBox} data-testid="compare-empty-hint">
            <FileDiff size={22} aria-hidden="true" />
            <span>{t("dr.compare.pickTwoHint")}</span>
          </div>
        ) : result && !result.ok ? (
          <div className={styles.errorBanner} role="alert" data-testid="compare-error-banner">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{t("dr.compare.failed", { message: result.error || "" })}</span>
          </div>
        ) : result?.summary?.identical ? (
          <div className={styles.identicalBanner} role="status" data-testid="compare-identical-banner">
            <CheckCircle2 size={15} aria-hidden="true" />
            <span>{t("dr.compare.identical")}</span>
          </div>
        ) : result?.ok && result.kind === "text" ? (
          <>
            {result.truncated && (
              <div className={styles.warnBanner} role="status">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{t("dr.compare.truncatedNotice")}</span>
              </div>
            )}
            {(result.textHunks ?? []).map((hunk) => {
              const badgeCls =
                hunk.kind === "added"
                  ? styles.kindAdded
                  : hunk.kind === "removed"
                    ? styles.kindRemoved
                    : styles.kindModified;
              const badgeLabel =
                hunk.kind === "added"
                  ? t("dr.compare.kindAdded")
                  : hunk.kind === "removed"
                    ? t("dr.compare.kindRemoved")
                    : t("dr.compare.kindModified");
              return (
                <article key={hunk.id} className={styles.hunkCard} data-testid="compare-text-hunk">
                  <div className={styles.hunkHead}>
                    <span className={styles.hunkLoc}>{hunk.locationLabel}</span>
                    <span className={`${styles.kindBadge} ${badgeCls}`}>{badgeLabel}</span>
                  </div>
                  {viewMode === "side_by_side" ? (
                    <div className={styles.sideBySideGrid} data-testid="compare-side-by-side">
                      <div className={`${styles.sideCell} ${styles.sideCellLeft}`}>
                        <span className={styles.sideColLabel}>
                          {hunk.baseLocation || t("dr.compare.colBase")}
                        </span>
                        {hunk.wordDiff && hunk.wordDiff.length > 0 ? (
                          renderWordSpans(hunk.wordDiff, "base")
                        ) : hunk.baseText ? (
                          <del className={styles.wordRemoved}>{hunk.baseText}</del>
                        ) : (
                          "—"
                        )}
                      </div>
                      <div className={`${styles.sideCell} ${styles.sideCellRight}`}>
                        <span className={styles.sideColLabel}>
                          {hunk.targetLocation || t("dr.compare.colTarget")}
                        </span>
                        {hunk.wordDiff && hunk.wordDiff.length > 0 ? (
                          renderWordSpans(hunk.wordDiff, "target")
                        ) : hunk.targetText ? (
                          <ins className={styles.wordAdded}>{hunk.targetText}</ins>
                        ) : (
                          "—"
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className={styles.hunkBody}>{renderHunkInline(hunk)}</div>
                  )}
                </article>
              );
            })}
          </>
        ) : result?.ok && result.kind === "spreadsheet" ? (
          <>
            {result.truncated && (
              <div className={styles.warnBanner} role="status">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{t("dr.compare.truncatedNotice")}</span>
              </div>
            )}
            {(result.sheetDiffs ?? []).map((sheet) => {
              const badgeCls =
                sheet.status === "added"
                  ? styles.kindAdded
                  : sheet.status === "removed"
                    ? styles.kindRemoved
                    : styles.kindModified;
              return (
                <section key={sheet.sheetName} className={styles.sheetCard} data-testid="compare-sheet-card">
                  <div className={styles.sheetHead}>
                    <span>{sheet.sheetName}</span>
                    <span className={`${styles.kindBadge} ${badgeCls}`}>{sheetStatusLabel(sheet)}</span>
                  </div>
                  {sheet.changedCells.length === 0 ? (
                    <div className={styles.hunkBody}>{t("dr.compare.sheetEmptyChanges")}</div>
                  ) : (
                    <div className={styles.cellTableScroll}>
                      <table className={styles.cellTable}>
                        <thead>
                          <tr>
                            <th>{t("dr.compare.colCell")}</th>
                            <th>{t("dr.compare.colBase")}</th>
                            <th>{t("dr.compare.colTarget")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sheet.changedCells.map((cell, idx) => (
                            <tr key={`${sheet.sheetName}:${cell.address}:${idx}`}>
                              <td className={styles.cellAddr}>
                                <span>
                                  {sheet.sheetName}!{cell.address}
                                </span>
                                {cell.rowKey && <span className={styles.cellRowKey}>{cell.rowKey}</span>}
                              </td>
                              <td className={styles.cellOld}>
                                <span>{cell.baseValue || "—"}</span>
                                {cell.baseFormula && (
                                  <span className={styles.cellFormula}>
                                    {t("dr.compare.formulaPrefix")}
                                    {cell.baseFormula}
                                  </span>
                                )}
                              </td>
                              <td className={styles.cellNew}>
                                <span>{cell.targetValue || "—"}</span>
                                {cell.targetFormula && (
                                  <span className={styles.cellFormula}>
                                    {t("dr.compare.formulaPrefix")}
                                    {cell.targetFormula}
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              );
            })}
          </>
        ) : null}
      </div>
    </div>
  );
}
