import type { FileEntry } from "@veloom/shared";
import { t as translate } from "@veloom/shared/I18n.js";
import { ArrowDown, ArrowUp, FileArchive, FilePlus2, GripVertical, Loader2, X } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../primitives/Dialog.js";
import { Input } from "../primitives/Input.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import type { FileMenuItem } from "./FileActionMenu.js";
import styles from "./WorkspaceBatchPack.module.css";

export interface MergeFilesToPdfInput {
  projectRoot: string;
  filePaths: string[];
  outputFileName?: string;
  targetDir?: string | null;
}

export interface MergeFilesToPdfResult {
  ok: boolean;
  savedPath?: string;
  relativePath?: string;
  pageCount?: number;
  sourceCount?: number;
  error?: string;
}

export interface PackCleanZipInput {
  projectRoot: string;
  paths: string[];
  outputFileName?: string;
  targetDir?: string | null;
}

export interface PackCleanZipResult {
  ok: boolean;
  savedPath?: string;
  relativePath?: string;
  entryCount?: number;
  skippedJunkCount?: number;
  skippedSymlinks?: string[];
  totalBytes?: number;
  error?: string;
}

interface BatchPackFilesApi {
  mergeFilesToPdf?: (input: MergeFilesToPdfInput) => Promise<MergeFilesToPdfResult>;
  packCleanZip?: (input: PackCleanZipInput) => Promise<PackCleanZipResult>;
}

const MERGEABLE_PDF_EXT_RE = /\.(?:pdf|png|jpe?g|webp|heic|heif)$/i;

function formatParentDir(entry: FileEntry): string | null {
  const normalized = (entry.relativePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx <= 0) return null;
  return normalized.slice(0, slashIdx);
}

export function isMergeablePdfFile(entry: FileEntry): boolean {
  return !entry.isDirectory && MERGEABLE_PDF_EXT_RE.test(entry.ext || entry.name);
}

export function canMergeSelectedToPdf(entries: readonly FileEntry[]): boolean {
  return entries.length >= 2 && entries.every(isMergeablePdfFile);
}

export async function mergeFilesToPdfSafe(input: MergeFilesToPdfInput): Promise<MergeFilesToPdfResult> {
  const api = tryGetVeloomClient()?.files as unknown as BatchPackFilesApi | undefined;
  if (!api?.mergeFilesToPdf) {
    return { ok: false, error: "Merge PDF API is unavailable" };
  }
  return api.mergeFilesToPdf(input);
}

export async function packCleanZipSafe(input: PackCleanZipInput): Promise<PackCleanZipResult> {
  const api = tryGetVeloomClient()?.files as unknown as BatchPackFilesApi | undefined;
  if (!api?.packCleanZip) {
    return { ok: false, error: "Pack clean ZIP API is unavailable" };
  }
  return api.packCleanZip(input);
}

export function collectVisibleTreeEntries(
  entries: readonly FileEntry[],
  childrenByDir: Readonly<Record<string, FileEntry[]>>,
  expandedDirs: Readonly<Record<string, boolean>>
): FileEntry[] {
  const flat: FileEntry[] = [];
  const walk = (list: readonly FileEntry[]) => {
    for (const item of list) {
      flat.push(item);
      if (item.isDirectory && expandedDirs[item.path]) {
        const kids = childrenByDir[item.path];
        if (kids && kids.length > 0) walk(kids);
      }
    }
  };
  walk(entries);
  return flat;
}

export function computeTreeSelectionUpdate(params: {
  prevPaths: readonly string[];
  anchorPath: string | null;
  clickedPath: string;
  orderedPaths: readonly string[];
  shiftKey?: boolean;
  multiKey?: boolean;
}): { nextPaths: string[]; nextAnchor: string } {
  const { prevPaths, anchorPath, clickedPath, orderedPaths, shiftKey, multiKey } = params;
  if (shiftKey && anchorPath) {
    const a = orderedPaths.indexOf(anchorPath);
    const b = orderedPaths.indexOf(clickedPath);
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      return { nextPaths: orderedPaths.slice(lo, hi + 1), nextAnchor: anchorPath };
    }
  }
  if (multiKey) {
    const exists = prevPaths.includes(clickedPath);
    const nextPaths = exists ? prevPaths.filter((p) => p !== clickedPath) : [...prevPaths, clickedPath];
    return { nextPaths, nextAnchor: clickedPath };
  }
  return { nextPaths: [clickedPath], nextAnchor: clickedPath };
}

export function useWorkspaceTreeSelection(
  rootEntries: readonly FileEntry[],
  childrenByDir: Readonly<Record<string, FileEntry[]>>,
  expandedDirs: Readonly<Record<string, boolean>>,
  projectRoot: string | null
) {
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const anchorRef = useRef<string | null>(null);
  const prevRootRef = useRef(projectRoot);

  useEffect(() => {
    if (prevRootRef.current === projectRoot) return;
    prevRootRef.current = projectRoot;
    setSelectedPaths([]);
    anchorRef.current = null;
  }, [projectRoot]);

  const flatEntries = useMemo(
    () => collectVisibleTreeEntries(rootEntries, childrenByDir, expandedDirs),
    [rootEntries, childrenByDir, expandedDirs]
  );

  useEffect(() => {
    const visibleSet = new Set(flatEntries.map((entry) => entry.path));
    if (anchorRef.current && !visibleSet.has(anchorRef.current)) {
      anchorRef.current = null;
    }
    setSelectedPaths((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter((p) => visibleSet.has(p));
      return next.length === prev.length ? prev : next;
    });
  }, [flatEntries]);

  const selectedPathSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);

  const selectedEntries = useMemo(() => {
    if (selectedPaths.length === 0) return [];
    const byPath = new Map(flatEntries.map((entry) => [entry.path, entry]));
    return selectedPaths.map((p) => byPath.get(p)).filter((e): e is FileEntry => Boolean(e));
  }, [flatEntries, selectedPaths]);

  const handleRowClick = useCallback(
    (entry: FileEntry, event: React.MouseEvent): boolean => {
      const multiKey = event.metaKey || event.ctrlKey;
      if (!event.shiftKey && !multiKey) {
        if (selectedPaths.length > 0) setSelectedPaths([]);
        anchorRef.current = entry.path;
        return false;
      }
      event.preventDefault();
      const orderedPaths = flatEntries.map((item) => item.path);
      const { nextPaths, nextAnchor } = computeTreeSelectionUpdate({
        prevPaths: selectedPaths,
        anchorPath: anchorRef.current,
        clickedPath: entry.path,
        orderedPaths,
        shiftKey: event.shiftKey,
        multiKey,
      });
      anchorRef.current = nextAnchor;
      setSelectedPaths(nextPaths);
      return true;
    },
    [flatEntries, selectedPaths]
  );

  const clear = useCallback(() => {
    setSelectedPaths([]);
    anchorRef.current = null;
  }, []);

  const isSelected = useCallback((path: string) => selectedPathSet.has(path), [selectedPathSet]);

  return {
    selectedPaths,
    selectedEntries,
    selectedRowClass: styles.treeRowSelected,
    isSelected,
    handleRowClick,
    clear,
  };
}

export interface MergeToPdfDialogProps {
  open: boolean;
  entries: FileEntry[];
  projectRoot: string;
  targetDir?: string | null;
  onClose: () => void;
  onSuccess: (result: MergeFilesToPdfResult) => void;
}

export function MergeToPdfDialog({
  open,
  entries,
  projectRoot,
  targetDir,
  onClose,
  onSuccess,
}: MergeToPdfDialogProps) {
  const { t } = useT();
  const [ordered, setOrdered] = useState<FileEntry[]>(entries);
  const [outputName, setOutputName] = useState("Merged.pdf");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const mountedRef = useRef(true);
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setOrdered(entries);
    setOutputName("Merged.pdf");
    setErrorText(null);
    setSubmitting(false);
  }, [open, entries]);

  const moveItem = (fromIdx: number, toIdx: number) => {
    if (toIdx < 0 || toIdx >= ordered.length || fromIdx === toIdx) return;
    setOrdered((prev) => {
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      if (!moved) return prev;
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const removeItem = (idx: number) => {
    if (ordered.length <= 2) return;
    setOrdered((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleConfirm = async () => {
    if (submitting || ordered.length < 2) return;
    const targetRoot = projectRoot;
    setSubmitting(true);
    setErrorText(null);
    try {
      const trimmed = outputName.trim();
      const res = await mergeFilesToPdfSafe({
        projectRoot: targetRoot,
        filePaths: ordered.map((item) => item.path),
        outputFileName: trimmed || "Merged.pdf",
        ...(targetDir ? { targetDir } : {}),
      });
      if (!mountedRef.current || projectRootRef.current !== targetRoot) return;
      if (res.ok) {
        onSuccess(res);
      } else {
        setErrorText(t("sf.batchPack.mergeFailed", { message: res.error || "Unknown error" }));
      }
    } catch (err) {
      if (!mountedRef.current || projectRootRef.current !== targetRoot) return;
      setErrorText(
        t("sf.batchPack.mergeFailed", { message: err instanceof Error ? err.message : String(err) })
      );
    } finally {
      if (mountedRef.current && projectRootRef.current === targetRoot) {
        setSubmitting(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => (!nextOpen && !submitting ? onClose() : undefined)}>
      <DialogContent size="md" data-testid="merge-pdf-dialog">
        <DialogHeader>
          <DialogTitle>{t("sf.batchPack.mergeDialogTitle")}</DialogTitle>
          <DialogDescription>{t("sf.batchPack.mergeDialogDesc")}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className={styles.fieldGroup}>
            <label className={styles.fieldLabel} htmlFor="merge-pdf-output-name">
              {t("sf.batchPack.outputNameLabel")}
            </label>
            <Input
              id="merge-pdf-output-name"
              data-testid="merge-pdf-filename-input"
              type="text"
              size="md"
              pill
              value={outputName}
              placeholder={t("sf.batchPack.outputNamePlaceholder")}
              disabled={submitting}
              onChange={(e) => setOutputName(e.target.value)}
            />
          </div>

          <p className={styles.orderHint}>{t("sf.batchPack.orderHint", { count: ordered.length })}</p>

          <ul className={styles.orderList} data-testid="merge-pdf-order-list">
            {ordered.map((entry, idx) => {
              const parentDir = formatParentDir(entry);
              return (
                <li
                  key={entry.path}
                  draggable={!submitting}
                  className={`${styles.orderItem}${overIdx === idx && dragIdx !== idx ? ` ${styles.orderItemDragOver}` : ""}`}
                  onDragStart={() => setDragIdx(idx)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setOverIdx(idx);
                  }}
                  onDragLeave={() => setOverIdx((cur) => (cur === idx ? null : cur))}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragIdx !== null && dragIdx !== idx) moveItem(dragIdx, idx);
                    setDragIdx(null);
                    setOverIdx(null);
                  }}
                  onDragEnd={() => {
                    setDragIdx(null);
                    setOverIdx(null);
                  }}
                >
                  <GripVertical size={13} className={styles.orderGrip} aria-hidden="true" />
                  <span className={styles.orderIndex}>{idx + 1}</span>
                  <div className={styles.orderMeta}>
                    <span className={styles.orderName} title={entry.name}>
                      {entry.name}
                    </span>
                    {parentDir && (
                      <span className={styles.orderRel} title={parentDir}>
                        {parentDir}
                      </span>
                    )}
                  </div>
                  <div className={styles.orderControls}>
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      className={styles.orderCtrlBtn}
                      title={t("sf.batchPack.moveUp")}
                      aria-label={`${t("sf.batchPack.moveUp")} ${entry.name}`}
                      disabled={submitting || idx === 0}
                      onClick={() => moveItem(idx, idx - 1)}
                    >
                      <ArrowUp size={13} aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      className={styles.orderCtrlBtn}
                      title={t("sf.batchPack.moveDown")}
                      aria-label={`${t("sf.batchPack.moveDown")} ${entry.name}`}
                      disabled={submitting || idx === ordered.length - 1}
                      onClick={() => moveItem(idx, idx + 1)}
                    >
                      <ArrowDown size={13} aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      className={`${styles.orderCtrlBtn} ${styles.orderCtrlBtnDanger}`}
                      title={t("sf.batchPack.removeItem")}
                      aria-label={`${t("sf.batchPack.removeItem")} ${entry.name}`}
                      disabled={submitting || ordered.length <= 2}
                      onClick={() => removeItem(idx)}
                    >
                      <X size={13} aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>

          {errorText && (
            <p className={styles.errorText} role="alert">
              {errorText}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" size="md" disabled={submitting} onClick={onClose}>
            {t("sf.common.cancel")}
          </Button>
          <Button
            variant="primary"
            size="md"
            data-testid="merge-pdf-confirm-btn"
            disabled={submitting || ordered.length < 2}
            onClick={() => void handleConfirm()}
          >
            {submitting ? (
              <Loader2 size={13} className="spin" aria-hidden="true" />
            ) : (
              <FilePlus2 size={13} aria-hidden="true" />
            )}
            <span>{submitting ? t("sf.batchPack.merging") : t("sf.batchPack.confirmMerge")}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SpaceBatchPackButtons({
  selectedEntries,
  packingZip,
  onMergePdf,
  onPackZip,
}: {
  selectedEntries: readonly FileEntry[];
  packingZip: boolean;
  onMergePdf: () => void;
  onPackZip: () => void;
}) {
  const { t } = useT();
  const canMerge = canMergeSelectedToPdf(selectedEntries);
  return (
    <>
      {canMerge && (
        <button
          type="button"
          className="vl-capsule-pill vl-capsule-accent"
          data-testid="space-batch-merge-pdf-btn"
          onClick={onMergePdf}
        >
          <FilePlus2 size={13} aria-hidden="true" />
          <span>{t("sf.batchPack.mergeToPdf")}</span>
        </button>
      )}
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-neutral"
        data-testid="space-batch-pack-zip-btn"
        disabled={selectedEntries.length < 1 || packingZip}
        onClick={onPackZip}
      >
        {packingZip ? (
          <Loader2 size={13} className="spin" aria-hidden="true" />
        ) : (
          <FileArchive size={13} aria-hidden="true" />
        )}
        <span>{packingZip ? t("sf.batchPack.packingZip") : t("sf.batchPack.packCleanZip")}</span>
      </button>
    </>
  );
}

export function TreeMultiSelectPackBar({
  selectedEntries,
  packingZip,
  onMergePdf,
  onPackZip,
  onClear,
}: {
  selectedEntries: readonly FileEntry[];
  packingZip: boolean;
  onMergePdf: () => void;
  onPackZip: () => void;
  onClear: () => void;
}) {
  const { t } = useT();
  if (selectedEntries.length < 1) return null;
  const canMerge = canMergeSelectedToPdf(selectedEntries);
  return (
    <div
      className={styles.treeSelectionBar}
      role="region"
      aria-label={t("sf.batchPack.selectionBarAria")}
      data-testid="tree-batch-pack-bar"
    >
      <div className={styles.treeSelectionHeader}>
        <span className={styles.treeSelectionLeft}>
          {t("sf.batchPack.selectionBarCount", { count: selectedEntries.length })}
        </span>
        <button
          type="button"
          className={styles.treeSelectionClear}
          title={t("sf.batchPack.clearSelection")}
          aria-label={t("sf.batchPack.clearSelection")}
          onClick={onClear}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.treeSelectionActions}>
        {canMerge && (
          <button
            type="button"
            className={`${styles.treeSelectionBtn} ${styles.treeSelectionBtnPrimary}`}
            data-testid="tree-merge-pdf-btn"
            onClick={onMergePdf}
          >
            <FilePlus2 size={12} aria-hidden="true" />
            <span>{t("sf.batchPack.mergePdfShort")}</span>
          </button>
        )}
        <button
          type="button"
          className={styles.treeSelectionBtn}
          data-testid="tree-pack-zip-btn"
          disabled={packingZip}
          onClick={onPackZip}
        >
          {packingZip ? (
            <Loader2 size={12} className="spin" aria-hidden="true" />
          ) : (
            <FileArchive size={12} aria-hidden="true" />
          )}
          <span>{packingZip ? t("sf.batchPack.packingZip") : t("sf.batchPack.packZipShort")}</span>
        </button>
      </div>
    </div>
  );
}

export function useWorkspaceBatchPack(params: {
  projectRoot: string | null;
  targetDir?: string | null;
  onRefresh: () => Promise<void> | void;
  onOpenPdfPath?: (savedPath: string) => void;
  onNotify: (message: string) => void;
  onClearSelection?: () => void;
}) {
  const { projectRoot, targetDir, onRefresh, onOpenPdfPath, onNotify, onClearSelection } = params;
  const [mergeEntries, setMergeEntries] = useState<FileEntry[] | null>(null);
  const [packingZip, setPackingZip] = useState(false);
  const mountedRef = useRef(true);
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const prevRootRef = useRef(projectRoot);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevRootRef.current === projectRoot) return;
    prevRootRef.current = projectRoot;
    setMergeEntries(null);
    setPackingZip(false);
  }, [projectRoot]);

  const openMergePdfDialog = useCallback((entries: readonly FileEntry[]) => {
    if (!canMergeSelectedToPdf(entries)) return;
    setMergeEntries([...entries]);
  }, []);

  const runPackCleanZip = useCallback(
    async (entries: readonly FileEntry[]) => {
      if (!projectRoot || entries.length < 1 || packingZip) return;
      const targetRoot = projectRoot;
      setPackingZip(true);
      try {
        const res = await packCleanZipSafe({
          projectRoot: targetRoot,
          paths: entries.map((e) => e.path),
          ...(targetDir ? { targetDir } : {}),
        });
        if (!mountedRef.current || projectRootRef.current !== targetRoot) return;
        if (res.ok) {
          const dest = res.relativePath || res.savedPath || ".zip";
          let msg = translate("sf.batchPack.zipSuccess", {
            count: res.entryCount ?? entries.length,
            path: dest,
          });
          if (res.skippedJunkCount && res.skippedJunkCount > 0) {
            msg += translate("sf.batchPack.zipJunkSkipped", { count: res.skippedJunkCount });
          }
          if (res.skippedSymlinks && res.skippedSymlinks.length > 0) {
            msg += translate("sf.batchPack.zipSymlinksSkipped", { count: res.skippedSymlinks.length });
          }
          onNotify(msg);
          onClearSelection?.();
          await onRefresh();
        } else {
          onNotify(translate("sf.batchPack.zipFailed", { message: res.error || "Unknown error" }));
        }
      } catch (err) {
        if (!mountedRef.current || projectRootRef.current !== targetRoot) return;
        onNotify(
          translate("sf.batchPack.zipFailed", {
            message: err instanceof Error ? err.message : String(err),
          })
        );
      } finally {
        if (mountedRef.current && projectRootRef.current === targetRoot) {
          setPackingZip(false);
        }
      }
    },
    [projectRoot, targetDir, packingZip, onNotify, onClearSelection, onRefresh]
  );

  const buildContextMenuItems = useCallback(
    (clickedEntry: FileEntry, selectedEntries: readonly FileEntry[]): FileMenuItem[] => {
      const targets =
        selectedEntries.length > 0 && selectedEntries.some((item) => item.path === clickedEntry.path)
          ? [...selectedEntries]
          : [clickedEntry];
      const items: FileMenuItem[] = [];
      if (canMergeSelectedToPdf(targets)) {
        items.push({
          label: translate("sf.batchPack.mergeToPdf"),
          icon: <FilePlus2 size={14} />,
          run: () => openMergePdfDialog(targets),
        });
      }
      if (targets.length >= 1) {
        items.push({
          label: translate("sf.batchPack.packCleanZip"),
          icon: <FileArchive size={14} />,
          disabled: packingZip,
          run: () => void runPackCleanZip(targets),
        });
      }
      return items.length > 0 ? [null, ...items] : [];
    },
    [openMergePdfDialog, packingZip, runPackCleanZip]
  );

  const dialog =
    mergeEntries && projectRoot ? (
      <MergeToPdfDialog
        open
        entries={mergeEntries}
        projectRoot={projectRoot}
        targetDir={targetDir}
        onClose={() => setMergeEntries(null)}
        onSuccess={(res) => {
          setMergeEntries(null);
          const dest = res.relativePath || res.savedPath || "Merged.pdf";
          onNotify(
            translate("sf.batchPack.mergeSuccess", {
              count: res.sourceCount ?? mergeEntries.length,
              pages: res.pageCount ?? 0,
              path: dest,
            })
          );
          onClearSelection?.();
          void Promise.resolve(onRefresh()).then(() => {
            if (res.savedPath) onOpenPdfPath?.(res.savedPath);
          });
        }}
      />
    ) : null;

  return {
    packingZip,
    openMergePdfDialog,
    runPackCleanZip,
    buildContextMenuItems,
    dialog,
  };
}

export function useWorkspaceTreeBatchPack(params: {
  projectRoot: string | null;
  rootEntries: readonly FileEntry[];
  childrenByDir: Readonly<Record<string, FileEntry[]>>;
  expandedDirs: Readonly<Record<string, boolean>>;
  onRefresh: () => Promise<void> | void;
  onOpenPdfPath?: (savedPath: string) => void;
  onNotify: (message: string) => void;
}) {
  const sel = useWorkspaceTreeSelection(
    params.rootEntries,
    params.childrenByDir,
    params.expandedDirs,
    params.projectRoot
  );
  const batch = useWorkspaceBatchPack({
    projectRoot: params.projectRoot,
    onRefresh: params.onRefresh,
    onOpenPdfPath: params.onOpenPdfPath,
    onNotify: params.onNotify,
    onClearSelection: sel.clear,
  });
  const selectionBar = (
    <TreeMultiSelectPackBar
      selectedEntries={sel.selectedEntries}
      packingZip={batch.packingZip}
      onMergePdf={() => batch.openMergePdfDialog(sel.selectedEntries)}
      onPackZip={() => void batch.runPackCleanZip(sel.selectedEntries)}
      onClear={sel.clear}
    />
  );
  return {
    selectedRowClass: sel.selectedRowClass,
    isSelected: sel.isSelected,
    handleRowClick: sel.handleRowClick,
    menuItemsFor: (entry: FileEntry) => batch.buildContextMenuItems(entry, sel.selectedEntries),
    selectionBar,
    dialog: batch.dialog,
  };
}
