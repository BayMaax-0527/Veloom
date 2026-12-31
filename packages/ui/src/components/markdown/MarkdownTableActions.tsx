import { Check, Copy, FileSpreadsheet } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../app/UseLocale.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import { pushFloatingToast } from "../FloatingToast.js";
import styles from "./MarkdownTableActions.module.css";
import { copyMarkdownTableToClipboard, type TableColumnAlignment } from "./RichClipboardCopy.js";

export interface ExportMarkdownTableXlsxInput {
  headers: string[];
  rows: string[][];
  title?: string;
  projectRoot?: string | null;
  saveToSpace?: boolean;
}

export interface ExportMarkdownTableXlsxResult {
  ok: boolean;
  canceled?: boolean;
  path?: string;
  relativePath?: string;
  error?: string;
}

type FilesBridgeWithTableExport = {
  exportMarkdownTableXlsx?: (input: ExportMarkdownTableXlsxInput) => Promise<ExportMarkdownTableXlsxResult>;
};

export interface MarkdownTableActionsProps {
  headers: string[];
  rows: string[][];
  alignments?: TableColumnAlignment[];
  title?: string;
  projectRoot?: string;
}

function fileBasename(filePath: string | undefined): string {
  if (!filePath) return "";
  return filePath.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

export function MarkdownTableActions({
  headers,
  rows,
  alignments,
  title,
  projectRoot,
}: MarkdownTableActionsProps) {
  const { t: tr } = useT();
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const exportTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (exportTimerRef.current !== null) window.clearTimeout(exportTimerRef.current);
    };
  }, []);

  async function handleCopyTable() {
    const ok = await copyMarkdownTableToClipboard(headers, rows, alignments);
    if (!ok) {
      pushFloatingToast(tr("cm.md.tableCopyFailed"), { tone: "error" });
      return;
    }
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1500);
  }

  async function handleExportXlsx() {
    if (exporting) return;
    const filesBridge = tryGetVeloomClient()?.files as FilesBridgeWithTableExport | undefined;
    const exportFn = filesBridge?.exportMarkdownTableXlsx;
    if (typeof exportFn !== "function") {
      pushFloatingToast(tr("cm.md.tableExportFailed"), { tone: "error" });
      return;
    }
    setExporting(true);
    try {
      const res = await exportFn({
        headers,
        rows,
        ...(title ? { title } : {}),
        ...(projectRoot ? { projectRoot } : {}),
      });
      if (res?.canceled) return;
      if (!res?.ok) {
        pushFloatingToast(res?.error || tr("cm.md.tableExportFailed"), { tone: "error" });
        return;
      }
      const name = fileBasename(res.relativePath || res.path);
      pushFloatingToast(name ? tr("cm.md.tableExported", { name }) : tr("cm.md.tableExportedGeneric"), {
        tone: "success",
      });
      setExported(true);
      if (exportTimerRef.current !== null) window.clearTimeout(exportTimerRef.current);
      exportTimerRef.current = window.setTimeout(() => {
        setExported(false);
        exportTimerRef.current = null;
      }, 1800);
    } catch (err) {
      pushFloatingToast(err instanceof Error ? err.message : tr("cm.md.tableExportFailed"), {
        tone: "error",
      });
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className={styles.toolbarRow}>
      <div className={styles.capsule} role="toolbar" aria-label={tr("cm.md.tableActionsAria")}>
        <button
          type="button"
          className={`${styles.actionBtn}${copied ? ` ${styles.actionBtnSuccess}` : ""}`}
          title={tr("cm.md.copyTableTitle")}
          onClick={() => void handleCopyTable()}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? tr("cm.common.copied") : tr("cm.md.copyTable")}</span>
        </button>
        <span className={styles.divider} aria-hidden="true" />
        <button
          type="button"
          className={`${styles.actionBtn}${exported ? ` ${styles.actionBtnSuccess}` : ""}`}
          title={tr("cm.md.exportTableXlsxTitle")}
          disabled={exporting}
          onClick={() => void handleExportXlsx()}
        >
          {exported ? (
            <Check size={12} aria-hidden="true" />
          ) : (
            <FileSpreadsheet size={12} aria-hidden="true" />
          )}
          <span>
            {exporting
              ? tr("cm.md.exportingTableXlsx")
              : exported
                ? tr("cm.md.exportedTableXlsx")
                : tr("cm.md.exportTableXlsx")}
          </span>
        </button>
      </div>
    </div>
  );
}

export function MarkdownTableBlock({
  children,
  ...actionProps
}: MarkdownTableActionsProps & { children: React.ReactNode }) {
  return (
    <div className={styles.tableBlock}>
      <MarkdownTableActions {...actionProps} />
      {children}
    </div>
  );
}
