import { AlertTriangle, FileArchive, FileText, Folder, FolderOutput, Loader2, Lock } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import styles from "./ExtraFormatPreview.module.css";
import {
  type ExtractZipResult,
  extractZipToSubfolderSafe,
  formatArchiveBytes,
  inspectZipEntriesSafe,
  type ZipArchivePreviewData,
  type ZipEntryInfo,
} from "./ExtraFormatTypes.js";
import { useFloatingToast } from "./FloatingToast.js";

export interface ArchivePreviewStageProps {
  filePath: string;
  projectRoot: string;
  fileName: string;
  data?: ZipArchivePreviewData | null;
  compact?: boolean;
  onExtracted?: (result: ExtractZipResult) => void;
  onRefreshFiles?: () => Promise<void> | void;
}

const DEPTH_CLASSES = ["", styles.depth1, styles.depth2, styles.depth3, styles.depth4, styles.depth5];

function entryDepth(entryPath: string): number {
  const clean = entryPath.replace(/^\/+|\/+$/g, "");
  if (!clean) return 0;
  const parts = clean.split("/").filter(Boolean);
  return Math.min(DEPTH_CLASSES.length - 1, Math.max(0, parts.length - 1));
}

function sortZipEntriesForTree(entries: readonly ZipEntryInfo[]): ZipEntryInfo[] {
  return [...entries].sort((a, b) => {
    const aNorm = a.path.replace(/\/+$/, "");
    const bNorm = b.path.replace(/\/+$/, "");
    if (aNorm === bNorm) return Number(b.isDirectory) - Number(a.isDirectory);
    return aNorm.localeCompare(bNorm, undefined, { numeric: true, sensitivity: "base" });
  });
}

export function ArchivePreviewStage({
  filePath,
  projectRoot,
  fileName,
  data: preloadedData,
  compact = false,
  onExtracted,
  onRefreshFiles,
}: ArchivePreviewStageProps) {
  const { t } = useT();
  const toast = useFloatingToast();
  const activeKey = `${projectRoot}::${filePath}`;
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const mountedRef = useRef(true);
  const [loadedState, setLoadedState] = useState<{
    key: string;
    data: ZipArchivePreviewData | null;
    error: string | null;
  } | null>(null);
  const [extracting, setExtracting] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeLoaded = loadedState?.key === activeKey ? loadedState : null;
  const data = preloadedData !== undefined ? preloadedData : (activeLoaded?.data ?? null);
  const loading = preloadedData === undefined && activeLoaded === null;
  const errorText = preloadedData === undefined ? (activeLoaded?.error ?? null) : null;

  useEffect(() => {
    setExtracting(false);
    if (preloadedData !== undefined) return;
    let cancelled = false;
    const reqKey = activeKey;
    void inspectZipEntriesSafe(filePath, projectRoot)
      .then((res) => {
        if (cancelled || !mountedRef.current) return;
        setLoadedState({ key: reqKey, data: res, error: null });
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current) return;
        setLoadedState({
          key: reqKey,
          data: null,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [activeKey, filePath, projectRoot, preloadedData]);

  const sortedEntries = useMemo(() => (data ? sortZipEntriesForTree(data.entries) : []), [data]);

  const handleExtract = async () => {
    if (extracting) return;
    const reqKey = activeKeyRef.current;
    setExtracting(true);
    try {
      const res = await extractZipToSubfolderSafe(filePath, projectRoot);
      if (!mountedRef.current || activeKeyRef.current !== reqKey) return;
      if (res.ok) {
        const dirLabel = res.relativeTargetDir || res.targetDir || fileName;
        toast.show(
          t("sf.archive.extractSuccess", {
            count: res.extractedCount ?? data?.totalEntries ?? 0,
            dir: dirLabel,
          })
        );
        onExtracted?.(res);
        await onRefreshFiles?.();
      } else {
        toast.error(t("sf.archive.extractFailed", { message: res.error || "Unknown error" }));
      }
    } catch (err) {
      if (!mountedRef.current || activeKeyRef.current !== reqKey) return;
      toast.error(
        t("sf.archive.extractFailed", {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      if (mountedRef.current && activeKeyRef.current === reqKey) {
        setExtracting(false);
      }
    }
  };

  if (loading) {
    return (
      <div className={styles.stageRoot}>
        <div className={styles.stateBox} role="status">
          <Loader2 size={18} className="spin" aria-hidden="true" />
          <span>{t("sf.archive.loading")}</span>
        </div>
      </div>
    );
  }

  if (errorText || !data) {
    return (
      <div className={styles.stageRoot}>
        <div className={styles.stateBox} role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <span>{t("sf.archive.loadFailed", { message: errorText || fileName })}</span>
        </div>
      </div>
    );
  }

  const totalSizeLabel = formatArchiveBytes(data.totalUncompressedBytes);

  return (
    <div className={styles.stageRoot} data-testid="archive-preview-stage">
      <div className={`${styles.stageScroll}${compact ? ` ${styles.stageScrollCompact}` : ""}`}>
        <div className={styles.summaryBar}>
          <div className={styles.summaryMeta}>
            <FileArchive size={15} className={styles.summaryIcon} aria-hidden="true" />
            <span className={styles.summaryCount}>
              {t("sf.archive.summary", { count: data.totalEntries, size: totalSizeLabel })}
            </span>
            {data.truncated && (
              <span className={styles.summaryMuted}>
                {t("sf.archive.truncatedHint", { shown: data.entries.length })}
              </span>
            )}
          </div>
          <button
            type="button"
            className={styles.extractBtn}
            data-testid="archive-extract-btn"
            disabled={extracting}
            onClick={() => void handleExtract()}
          >
            {extracting ? (
              <Loader2 size={13} className="spin" aria-hidden="true" />
            ) : (
              <FolderOutput size={13} aria-hidden="true" />
            )}
            <span>{extracting ? t("sf.archive.extracting") : t("sf.archive.extractBtn")}</span>
          </button>
        </div>

        {data.skippedUnsafeCount > 0 && (
          <div className={styles.warnBanner} role="alert" data-testid="archive-unsafe-warning">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t("sf.archive.skippedUnsafeNotice", { count: data.skippedUnsafeCount })}</span>
          </div>
        )}

        {sortedEntries.length === 0 ? (
          <div className={styles.stateBox}>{t("sf.archive.empty")}</div>
        ) : (
          <div className={styles.archiveTable} role="list" aria-label={data.fileName || fileName}>
            <div className={styles.archiveHeaderRow}>
              <span>{t("sf.archive.colName")}</span>
              <span>{t("sf.archive.colSize")}</span>
            </div>
            {sortedEntries.map((entry) => {
              const depthCls = DEPTH_CLASSES[entryDepth(entry.path)] ?? "";
              return (
                <div key={entry.path} className={styles.archiveRow} role="listitem">
                  <div className={`${styles.archiveEntryCell}${depthCls ? ` ${depthCls}` : ""}`}>
                    {entry.isDirectory ? (
                      <Folder size={14} className={styles.archiveEntryIcon} aria-hidden="true" />
                    ) : (
                      <FileText size={14} className={styles.archiveEntryIcon} aria-hidden="true" />
                    )}
                    <span
                      className={`${styles.archiveEntryName}${entry.isDirectory ? ` ${styles.archiveEntryDir}` : ""}`}
                      title={entry.path}
                    >
                      {entry.name || entry.path}
                    </span>
                    {entry.path !== entry.name && (
                      <span className={styles.archiveEntryPath} title={entry.path}>
                        {entry.path}
                      </span>
                    )}
                    {entry.encrypted && (
                      <span className={styles.archiveBadge}>
                        <Lock size={10} aria-hidden="true" />
                        <span>{t("sf.archive.encryptedBadge")}</span>
                      </span>
                    )}
                  </div>
                  <span className={styles.archiveSizeCell}>
                    {entry.isDirectory ? "—" : formatArchiveBytes(entry.sizeBytes)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <FileArchive size={12} aria-hidden="true" />
          <span>ZIP · {t("sf.archive.summary", { count: data.totalEntries, size: totalSizeLabel })}</span>
        </span>
        <span className="vl-viewer-statusbar-right">{t("sf.archive.readOnlyStatus")}</span>
      </footer>
    </div>
  );
}
