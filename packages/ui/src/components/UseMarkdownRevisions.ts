import { useCallback, useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import type { MarkdownExportFormat } from "./markdown/Export.js";
import type { MarkdownEditorMode } from "./markdown/MarkdownEditorHelpers.js";
import { computeManualRevisions, type ManualRevision, replaceRevisionText } from "./markdown/Revisions.js";

export interface UseMarkdownRevisionsOptions {
  draft: string;
  body: string;
  mode: MarkdownEditorMode;
  isMarkdown: boolean;
  effectiveDocumentTitle: string;
  documentFilePath?: string;
  projectRoot?: string;
  setMode: (mode: MarkdownEditorMode) => void;
  commitChange: (next: string, forceHistory?: boolean) => void;
  flashToast: (msg: string, duration?: number) => void;
}

export function useMarkdownRevisions({
  draft,
  body,
  mode,
  isMarkdown,
  effectiveDocumentTitle,
  documentFilePath,
  projectRoot,
  setMode,
  commitChange,
  flashToast,
}: UseMarkdownRevisionsOptions) {
  const { t } = useT();
  const [revisionBase, setRevisionBase] = useState<string | null>(null);
  const [revisionExitModal, setRevisionExitModal] = useState(false);
  const [exporting, setExporting] = useState(false);

  const manualRevisions = useMemo(
    () => (revisionBase !== null ? computeManualRevisions(revisionBase, draft) : []),
    [revisionBase, draft]
  );

  const toggleRevisionMode = useCallback(() => {
    if (revisionBase === null) {
      if (mode === "preview") setMode(isMarkdown ? "rich" : "edit");
      setRevisionBase(draft);
      flashToast(t("cc.mdEditor.revisionOn"));
      return;
    }
    if (manualRevisions.length > 0) {
      setRevisionExitModal(true);
    } else {
      setRevisionBase(null);
    }
  }, [revisionBase, mode, isMarkdown, draft, manualRevisions.length, flashToast, setMode, t]);

  const resolveSingleRevision = useCallback(
    (change: ManualRevision, accept: boolean) => {
      if (revisionBase === null) return;
      if (accept) {
        if (revisionBase.slice(change.offset, change.offset + change.original.length) !== change.original) {
          flashToast(t("cc.mdEditor.revisionBaseChanged"));
          return;
        }
        setRevisionBase(
          replaceRevisionText(revisionBase, change.offset, change.original, change.replacement)
        );
      } else {
        if (
          draft.slice(change.draftOffset, change.draftOffset + change.replacement.length) !==
          change.replacement
        ) {
          flashToast(t("cc.mdEditor.bodyChanged"));
          return;
        }
        const restored = replaceRevisionText(draft, change.draftOffset, change.replacement, change.original);
        commitChange(restored, true);
      }
    },
    [revisionBase, draft, commitChange, flashToast, t]
  );

  const acceptAllRevisions = useCallback(() => {
    if (revisionBase === null) return;
    setRevisionBase(draft);
    flashToast(t("cc.mdEditor.acceptedAllRevisions"));
  }, [revisionBase, draft, flashToast, t]);

  const rejectAllRevisions = useCallback(() => {
    if (revisionBase === null) return;
    commitChange(revisionBase, true);
    flashToast(t("cc.mdEditor.rejectedAllRevisions"));
  }, [revisionBase, commitChange, flashToast, t]);

  const handleExport = useCallback(
    async (format: MarkdownExportFormat) => {
      if (exporting) return;
      setExporting(true);
      try {
        const { exportMarkdownToFile } = await import("./markdown/Export.js");
        const res = await exportMarkdownToFile(
          effectiveDocumentTitle,
          format === "markdown" ? draft : body,
          format,
          {
            documentFilePath,
            projectRoot,
          }
        );
        if (res.canceled) return;
        if (res.ok) {
          const labelMap: Record<MarkdownExportFormat, string> = {
            html: "HTML",
            docx: "Word (.docx)",
            pdf: "PDF",
            png: "PNG",
            markdown: "Markdown",
            print: t("cc.mdEditor.printLabel"),
          };
          flashToast(
            format === "print"
              ? t("cc.mdEditor.openedPrint")
              : t("cc.mdEditor.exportedFormat", { format: labelMap[format] })
          );
        } else if (res.error) {
          flashToast(t("cc.mdEditor.exportFailed", { error: res.error }), 4000);
        }
      } catch (error) {
        flashToast(
          t("cc.mdEditor.exportFailed", { error: error instanceof Error ? error.message : String(error) }),
          4000
        );
      } finally {
        setExporting(false);
      }
    },
    [effectiveDocumentTitle, draft, body, exporting, documentFilePath, projectRoot, flashToast, t]
  );

  const confirmExitRevision = useCallback(() => {
    setRevisionBase(null);
    setRevisionExitModal(false);
  }, []);

  const rebaseRevisionBase = useCallback((transform: (base: string) => string) => {
    setRevisionBase((prev) => (prev === null ? null : transform(prev)));
  }, []);

  return {
    revisionActive: revisionBase !== null,
    revisionExitModal,
    setRevisionExitModal,
    manualRevisions,
    exporting,
    toggleRevisionMode,
    resolveSingleRevision,
    acceptAllRevisions,
    rejectAllRevisions,
    confirmExitRevision,
    rebaseRevisionBase,
    handleExport,
  };
}
