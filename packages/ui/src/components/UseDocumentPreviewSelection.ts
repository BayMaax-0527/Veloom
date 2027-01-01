import type { FileEntry, PromptAttachment } from "@veloom/shared";
import { useCallback, useEffect, useRef } from "react";
import { useT } from "../app/UseLocale.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import {
  type ActivePreviewSelectionScope,
  buildMindMapBranchAttachment,
  buildPdfAnchorDocScope,
  buildPdfPagesDocScope,
  buildPptAnchorDocScope,
  buildPptSlidesDocScope,
  buildScopedFileAttachment,
  buildSpreadsheetDocScope,
  buildWordDocScope,
  type PromptAttachmentDocScope,
} from "./ScopedPreviewSelection.js";

export interface UseDocumentPreviewSelectionOptions {
  active: boolean;
  entry: FileEntry;
  onAttachFileToChat?: (attachment: PromptAttachment) => void | boolean | Promise<void | boolean>;
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onRegisterActivePreviewSelection?: (selection: ActivePreviewSelectionScope | null) => void;
  handleMindMapAnchor: (
    anchor: { nodeId?: string; nodeIds?: string[]; nodePath: string[]; summary: string } | null
  ) => void;
  handleChartAnchor: (summary: string | null) => void;
  handleSheetRange: (
    anchor: { range: string; sourceRange?: string; selectedRows?: number[]; previewText: string } | null
  ) => void;
  handleOfficeAnchor: (anchor: OfficeAnchorPayload | null) => void;
}

export function useDocumentPreviewSelection({
  active,
  entry,
  onAttachFileToChat,
  onAskAiForSelection,
  onRegisterActivePreviewSelection,
  handleMindMapAnchor,
  handleChartAnchor,
  handleSheetRange,
  handleOfficeAnchor,
}: UseDocumentPreviewSelectionOptions) {
  const { t } = useT();
  const registerSelectionRef = useRef(onRegisterActivePreviewSelection);
  registerSelectionRef.current = onRegisterActivePreviewSelection;
  const activeSelectionRef = useRef<ActivePreviewSelectionScope | null>(null);

  const reportPreviewSelection = useCallback(
    (next: ActivePreviewSelectionScope | null) => {
      activeSelectionRef.current = next;
      if (active) registerSelectionRef.current?.(next);
    },
    [active]
  );

  useEffect(() => {
    if (!active || !entry.path) return;
    registerSelectionRef.current?.(activeSelectionRef.current);
    return () => {
      registerSelectionRef.current?.(null);
    };
  }, [active, entry.path]);

  const emitScopedAttachment = useCallback(
    (attachment: PromptAttachment) => {
      if (onAttachFileToChat) {
        void onAttachFileToChat(attachment);
      } else {
        onAskAiForSelection("", attachment);
      }
    },
    [onAttachFileToChat, onAskAiForSelection]
  );

  const handleSendMindMapSelection = useCallback(
    (nodeIds?: string[]) => {
      emitScopedAttachment(buildMindMapBranchAttachment(entry, nodeIds ?? []));
    },
    [emitScopedAttachment, entry]
  );

  const handleAskAiScoped = useCallback(
    (scope: PromptAttachmentDocScope) => {
      emitScopedAttachment(buildScopedFileAttachment(entry, scope));
    },
    [emitScopedAttachment, entry]
  );

  const handleTrackedMindMapAnchor = useCallback(
    (anchor: { nodeId?: string; nodeIds?: string[]; nodePath: string[]; summary: string } | null) => {
      handleMindMapAnchor(anchor);
      const ids = anchor?.nodeIds?.length ? anchor.nodeIds : [];
      if (ids.length === 0) {
        reportPreviewSelection(null);
        return;
      }
      const label =
        ids.length === 1 && anchor?.nodePath?.length
          ? anchor.nodePath[anchor.nodePath.length - 1]!
          : t("cm.scope.mindmapNodes", { count: ids.length });
      reportPreviewSelection({
        label,
        buildAttachment: () => buildMindMapBranchAttachment(entry, ids),
      });
    },
    [entry, handleMindMapAnchor, reportPreviewSelection, t]
  );

  const handleTrackedSheetRange = useCallback(
    (
      anchor: { range: string; sourceRange?: string; selectedRows?: number[]; previewText: string } | null
    ) => {
      handleSheetRange(anchor);
      if (!anchor?.range) {
        reportPreviewSelection(null);
        return;
      }
      const scope = buildSpreadsheetDocScope(
        anchor.sourceRange ?? anchor.range,
        anchor.previewText,
        anchor.selectedRows
      );
      reportPreviewSelection({
        label: scope.label,
        buildAttachment: () => buildScopedFileAttachment(entry, scope),
      });
    },
    [entry, handleSheetRange, reportPreviewSelection]
  );

  const handleTrackedOfficeAnchor = useCallback(
    (anchor: OfficeAnchorPayload | null) => {
      handleOfficeAnchor(anchor);
      if (!anchor) {
        reportPreviewSelection(null);
        return;
      }
      let scope: PromptAttachmentDocScope | null = null;
      if (anchor.multiPages && anchor.multiPages.length > 0) {
        scope =
          anchor.kind === "ppt"
            ? buildPptSlidesDocScope(anchor.multiPages)
            : buildPdfPagesDocScope(anchor.multiPages);
      } else if (anchor.kind === "pdf" && anchor.pageNumber) {
        scope = buildPdfAnchorDocScope({
          pageNumber: anchor.pageNumber,
          regionRect: anchor.regionRect,
          extractedText: anchor.selectedText,
        });
      } else if (anchor.kind === "word" && (anchor.paragraphIndex || anchor.selectedText)) {
        scope = buildWordDocScope({
          blockIndex: anchor.paragraphIndex,
          endParagraph: anchor.endParagraph,
          selectedText: anchor.selectedText,
        });
      } else if (anchor.kind === "ppt" && anchor.slideNumber) {
        scope = buildPptAnchorDocScope({
          slideNumber: anchor.slideNumber,
          regionRect: anchor.regionRect,
          selectedText: anchor.selectedText,
          isBlock: Boolean(anchor.slideBlockId),
        });
      }
      if (!scope) {
        reportPreviewSelection(null);
        return;
      }
      const resolvedScope = scope;
      reportPreviewSelection({
        label: resolvedScope.label,
        buildAttachment: () => buildScopedFileAttachment(entry, resolvedScope),
      });
    },
    [entry, handleOfficeAnchor, reportPreviewSelection]
  );

  const handleTrackedChartAnchor = useCallback(
    (summary: string | null) => {
      handleChartAnchor(summary);
      if (!summary) {
        reportPreviewSelection(null);
        return;
      }
      reportPreviewSelection({
        label: summary.slice(0, 48),
        buildAttachment: () => ({
          id: `file:${entry.path}`,
          kind: "file",
          name: entry.name,
          path: entry.path,
          relativePath: entry.relativePath,
        }),
      });
    },
    [entry.name, entry.path, entry.relativePath, handleChartAnchor, reportPreviewSelection]
  );

  const handleAskAiForChart = useCallback(
    (promptText: string) => {
      onAskAiForSelection(promptText, {
        id: `file:${entry.path}`,
        kind: "file",
        name: entry.name,
        path: entry.path,
        relativePath: entry.relativePath,
      });
    },
    [entry.name, entry.path, entry.relativePath, onAskAiForSelection]
  );

  return {
    handleSendMindMapSelection,
    handleAskAiScoped,
    handleTrackedMindMapAnchor,
    handleTrackedSheetRange,
    handleTrackedOfficeAnchor,
    handleTrackedChartAnchor,
    handleAskAiForChart,
  };
}
