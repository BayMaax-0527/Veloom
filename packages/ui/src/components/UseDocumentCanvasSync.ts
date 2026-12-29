import type { FileEntry, OfficePreviewData } from "@veloom/shared";
import { isMarkdownExt } from "@veloom/shared/AttachmentTypes.js";
import { useCallback, useEffect, useRef } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";

export interface UseDocumentCanvasSyncOptions {
  active: boolean;
  loading: boolean;
  errorText: string | null;
  projectRoot: string;
  entry: FileEntry;
  revision: string;
  isMap: boolean;
  isChart: boolean;
  isSheet: boolean;
  isOffice: boolean;
  isTextEditable: boolean;
  officeKind?: OfficePreviewData["kind"];
}

export function useDocumentCanvasSync({
  active,
  loading,
  errorText,
  projectRoot,
  entry,
  revision,
  isMap,
  isChart,
  isSheet,
  isOffice,
  isTextEditable,
  officeKind,
}: UseDocumentCanvasSyncOptions) {
  const mapSelection = useRef("");

  // Sync file watcher whenever this preview tab becomes active
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const files = getVeloomClient().files;
    void files
      .watchFile(entry.path, projectRoot)
      .then(() => {
        if (cancelled) void files.unwatchFile(entry.path, projectRoot).catch(() => {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      void files.unwatchFile(entry.path, projectRoot).catch(() => {});
      void files.setActiveCanvas(projectRoot, null).catch(() => {});
    };
  }, [active, entry.path, projectRoot]);

  // Sync active canvas metadata once content is loaded
  useEffect(() => {
    if (!active || loading || errorText) return;
    const canvasKind = isMap
      ? "mindmap"
      : isChart || isSheet
        ? "spreadsheet"
        : isOffice
          ? (officeKind ?? "office")
          : isMarkdownExt(entry.ext)
            ? "markdown"
            : isTextEditable
              ? "text"
              : "other";
    void getVeloomClient()
      .files.setActiveCanvas(projectRoot, {
        filePath: entry.path,
        targetId: entry.relativePath,
        title: entry.name,
        kind: canvasKind,
        revision: isMap || isChart || isTextEditable ? revision : undefined,
      })
      .catch(() => {});
  }, [
    active,
    loading,
    errorText,
    entry.path,
    entry.relativePath,
    entry.name,
    entry.ext,
    isMap,
    isChart,
    isOffice,
    isSheet,
    isTextEditable,
    officeKind,
    projectRoot,
    revision,
  ]);

  const handleTextSelection = useCallback(
    (selectedText: string) => {
      if (!active) return;
      void getVeloomClient()
        .files.setActiveCanvas(projectRoot, {
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: isMarkdownExt(entry.ext) ? "markdown" : "text",
          selectedText: selectedText || undefined,
          revision,
        })
        .catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name, entry.ext, revision]
  );

  const handleMindMapAnchor = useCallback(
    (anchor: { nodeId?: string; nodePath: string[]; summary: string } | null) => {
      if (!active) return;
      mapSelection.current = anchor?.summary ?? "";
      void getVeloomClient()
        .files.setActiveCanvas(projectRoot, {
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: "mindmap",
          mindmapNodeId: anchor?.nodeId,
          mindmapNodePath: anchor?.nodePath,
          selectedText: anchor?.summary,
          revision,
        })
        .catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name, revision]
  );

  const handleChartAnchor = useCallback(
    (summary: string | null) => {
      if (!active) return;
      void getVeloomClient()
        .files.setActiveCanvas(projectRoot, {
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: "spreadsheet",
          selectedText: summary ?? undefined,
          revision,
        })
        .catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name, revision]
  );

  const handleSheetRange = useCallback(
    (anchor: { range: string; previewText: string } | null) => {
      if (!active) return;
      void getVeloomClient()
        .files.setActiveCanvas(projectRoot, {
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: "spreadsheet",
          sheetRange: anchor?.range,
          selectedText: anchor?.previewText,
        })
        .catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name]
  );

  const handleOfficeAnchor = useCallback(
    (anchor: OfficeAnchorPayload | null) => {
      if (!active) return;
      void getVeloomClient()
        .files.setActiveCanvas(projectRoot, {
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: anchor?.kind ?? officeKind ?? "office",
          pageNumber: anchor?.pageNumber,
          regionRect: anchor?.regionRect,
          paragraphIndex: anchor?.paragraphIndex,
          slideNumber: anchor?.slideNumber,
          slideBlockId: anchor?.slideBlockId,
          selectedText: anchor?.selectedText,
        })
        .catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name, officeKind]
  );

  return {
    handleTextSelection,
    handleMindMapAnchor,
    handleChartAnchor,
    handleSheetRange,
    handleOfficeAnchor,
  };
}
