import { sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { FileText } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  isChartFileName,
  isMarkdownExt,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
} from "../../../shared/src/AttachmentTypes.js";
import { ChartPreviewCanvas } from "./charts/ChartPreviewCanvas.js";
import { isAudioMediaExt, isImageMediaExt, isVideoMediaExt } from "../../../shared/src/MediaPortals.js";
import { MediaPreviewStage } from "./MediaPreviewStage.js";
import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  SpreadsheetPreviewData,
  SearchLocation,
} from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { type AutoSaveScope, flushAllAutoSaves, registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import {
  CodeFileEditor,
  MarkdownEditor,
  MindMapCanvas,
  OfficeDocPreview,
  SpreadsheetPreview,
} from "./LazyDocumentEditors.js";
import { useFloatingToast } from "./FloatingToast.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import {
  DocumentPreviewFileActions,
  DocumentPreviewHeader,
  formatPreviewMediaMeta,
} from "./DocumentPreviewHeader.js";
import { canReviewDraftFile, clearEditorDraft } from "./EditorDrafts.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import { usePreviewTransferSync } from "./UseWorkbenchDockSync.js";
import {
  matchesDeletedPath,
  observeHiddenMediaPause,
  pauseMediaElementsIn,
  subscribeProjectFileDeleted,
} from "./SpaceViewHelpers.js";

interface DocumentPreviewTabProps {
  projectRoot: string;
  entry: FileEntry;
  initialMode?: MarkdownEditorMode;
  initialLine?: number;
  lineSeq?: number;
  location?: SearchLocation;
  active: boolean;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
  onOpenFileTree?: () => void;
  onOpenInSpace?: (filePath: string) => void;
  onAskAiForSelection: (promptText: string) => void;
  inlineAiStatus?: DocumentAiStatus | null;
  onInlineAiRewrite?: (payload: {
    filePath: string;
    label: string;
    prompt: string;
  }) => Promise<{ requestId: string; sessionId: string } | null>;
  onOpenInlineAiReply?: (filePath: string) => void;
  fileDrafts?: CanvasDraftRecord[];
  onRefreshDrafts?: () => Promise<void>;
}

export function DocumentPreviewTab(props: DocumentPreviewTabProps) {
  return <DocumentPreviewFile key={JSON.stringify([props.projectRoot, props.entry.path])} {...props} />;
}

function DocumentPreviewFile({
  projectRoot,
  entry,
  initialMode = "preview",
  initialLine,
  lineSeq,
  location,
  active,
  fileChangedSignal,
  onDirtyChange,
  onOpenLocalFile,
  onOpenWebUrl,
  onOpenFileTree,
  onOpenInSpace,
  onAskAiForSelection,
  inlineAiStatus = null,
  onInlineAiRewrite,
  onOpenInlineAiReply,
  fileDrafts = [],
  onRefreshDrafts,
}: DocumentPreviewTabProps) {
  const { t } = useT();
  const [content, setContent] = useState("");
  const [revision, setRevision] = useState("");
  const [spreadsheetData, setSpreadsheetData] = useState<SpreadsheetPreviewData | null>(null);
  const [officeData, setOfficeData] = useState<OfficePreviewData | null>(null);
  const [imageData, setImageData] = useState<{ dataUrl: string; size: number; mimeType: string } | null>(
    null
  );
  const [imageZoom, setImageZoom] = useState(1);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [externalConflict, setExternalConflict] = useState(false);
  const mapSelection = useRef("");
  const revisionRef = useRef("");
  const lastSelfSaveAtRef = useRef(0);
  const lastHandledSignalSeqRef = useRef(0);
  const reloadingRef = useRef(false);
  const deletedRef = useRef(false);
  const dpRootRef = useRef<HTMLDivElement | null>(null);
  const diskGeneration = useRef(0);
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [diskReloadPending, setDiskReloadPending] = useState(false);
  const isCsvOrTsv = entry.ext.toLowerCase() === ".csv" || entry.ext.toLowerCase() === ".tsv";
  const [csvSourceMode, setCsvSourceMode] = useState(false);
  const csvSourceModeRef = useRef(false);
  csvSourceModeRef.current = csvSourceMode;
  const retiredOrReloading = () => reloadingRef.current || editorGeneration !== diskGeneration.current;
  const toast = useFloatingToast();

  const isMap = isMindMapFileName(entry.name);
  const isChart = isChartFileName(entry.name);
  const isSheet = isSpreadsheetExt(entry.ext);
  const isOffice = isOfficeDocExt(entry.ext);
  const isSvg = entry.ext.toLowerCase() === ".svg";
  const isImage = !isSvg && isImageMediaExt(entry.ext);
  const isVideo = isVideoMediaExt(entry.ext);
  const isAudio = isAudioMediaExt(entry.ext);
  const isTextEditable =
    !isMap && !isChart && !isSheet && !isOffice && !isImage && !isVideo && canReviewDraftFile(entry.ext);
  const isMarkdownDoc = isTextEditable && isMarkdownExt(entry.ext);

  const dirtyChangeRef = useRef(onDirtyChange);
  dirtyChangeRef.current = onDirtyChange;
  const handleDirtyChange = useCallback((nextDirty: boolean) => {
    dirtyRef.current = nextDirty;
    setDirty(nextDirty);
    dirtyChangeRef.current?.(nextDirty);
  }, []);

  const tabAutoSaveScope: AutoSaveScope = `workbench:${entry.path}`;
  usePreviewTransferSync(entry, dpRootRef, initialMode);
  const isManualDirtyEditor = isOffice || (isSheet && !csvSourceMode);
  useEffect(() => {
    if (!isManualDirtyEditor) return;
    return registerAutoSaveFlush(
      () => Promise.resolve(deletedRef.current || !dirtyRef.current),
      tabAutoSaveScope
    );
  }, [isManualDirtyEditor, tabAutoSaveScope]);

  useEffect(() => {
    return subscribeProjectFileDeleted((detail) => {
      if (!sameWorkspacePath(detail.root, projectRoot) || !matchesDeletedPath(entry.path, detail)) return;
      deletedRef.current = true;
      clearEditorDraft(entry.path, "md");
      clearEditorDraft(entry.path, "map");
      handleDirtyChange(false);
      setExternalConflict(false);
      setErrorText(t("sf.space.fileUnavailable", { name: entry.name }));
    });
  }, [entry.name, entry.path, handleDirtyChange, projectRoot, t]);

  useEffect(() => {
    if (!active) pauseMediaElementsIn(dpRootRef.current);
  }, [active]);

  useEffect(() => observeHiddenMediaPause(() => dpRootRef.current), []);

  const loadSequence = useRef(0);
  const loadContent = useCallback(
    async (discardLocalDraft = false, silent = false): Promise<boolean> => {
      const sequence = ++loadSequence.current;
      const replaceEditor = discardLocalDraft && (isMap || isChart || isTextEditable || isSheet || isOffice);
      if (replaceEditor) {
        reloadingRef.current = true;
        setDiskReloadPending(true);
      } else if (!silent) {
        setLoading(true);
        setExternalConflict(false);
      }
      setErrorText(null);
      try {
        if (isMap || isChart || isTextEditable) {
          const res = await window.veloom.files.readText(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return false;
          if (replaceEditor) {
            clearEditorDraft(entry.path, isMap ? "map" : "md");
            setEditorGeneration(++diskGeneration.current);
            handleDirtyChange(false);
            setExternalConflict(false);
          }
          setContent(res.content);
          revisionRef.current = res.revision;
          setRevision(res.revision);
          setSpreadsheetData(null);
          setOfficeData(null);
          setImageData(null);
        } else if (isSheet) {
          const data = await window.veloom.files.readSpreadsheet(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return false;
          const csvSnap = isCsvOrTsv
            ? csvSourceModeRef.current
              ? await window.veloom.files.readText(entry.path, projectRoot)
              : await window.veloom.files.readText(entry.path, projectRoot).catch(() => null)
            : null;
          if (sequence !== loadSequence.current) return false;
          if (replaceEditor) {
            if (isCsvOrTsv) clearEditorDraft(entry.path, "md");
            setEditorGeneration(++diskGeneration.current);
            handleDirtyChange(false);
            setExternalConflict(false);
          }
          setSpreadsheetData(data);
          if (csvSnap) {
            setContent(csvSnap.content);
            revisionRef.current = csvSnap.revision;
            setRevision(csvSnap.revision);
          }
          setOfficeData(null);
          setImageData(null);
        } else if (isOffice) {
          const data = await window.veloom.files.readOfficePreview(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return false;
          if (replaceEditor) {
            setEditorGeneration(++diskGeneration.current);
            handleDirtyChange(false);
            setExternalConflict(false);
          }
          setOfficeData(data);
          setSpreadsheetData(null);
          setImageData(null);
        } else if (isImage) {
          const data = await window.veloom.files.readImageDataUrl(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return false;
          setImageData(data);
          setSpreadsheetData(null);
          setOfficeData(null);
        } else if (isVideo || isAudio) {
          setSpreadsheetData(null);
          setOfficeData(null);
          setImageData(null);
        } else {
          setContent(
            t("cm.doc.unsupportedBinary", {
              ext: entry.ext || t("cm.doc.unknownExt"),
              path: entry.relativePath,
            })
          );
        }
        return true;
      } catch (err) {
        if (sequence !== loadSequence.current) return false;
        const message = err instanceof Error ? err.message : String(err);
        if (replaceEditor) toast.error(t("cm.doc.readFailed", { message }));
        else setErrorText(message);
        return false;
      } finally {
        if (sequence === loadSequence.current) {
          reloadingRef.current = false;
          setDiskReloadPending(false);
          setLoading(false);
        }
      }
    },
    [
      entry.path,
      entry.ext,
      entry.relativePath,
      isImage,
      isCsvOrTsv,
      isMap,
      isChart,
      isOffice,
      isSheet,
      isTextEditable,
      isVideo,
      handleDirtyChange,
      projectRoot,
      toast,
      t,
    ]
  );

  useEffect(() => {
    void loadContent();
    return () => {
      loadSequence.current++;
    };
  }, [loadContent]);

  // Sync active canvas state & file watcher whenever this preview tab becomes active
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void window.veloom.files
      .watchFile(entry.path, projectRoot)
      .then(() => {
        if (cancelled) void window.veloom.files.unwatchFile(entry.path, projectRoot).catch(() => {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      void window.veloom.files.unwatchFile(entry.path, projectRoot).catch(() => {});
      void window.veloom.files.setActiveCanvas(projectRoot, null).catch(() => {});
    };
  }, [active, entry.path, projectRoot]);

  useEffect(() => {
    if (!active || loading || errorText) return;
    const canvasKind = isMap
      ? "mindmap"
      : isChart || isSheet
        ? "spreadsheet"
        : isOffice
          ? (officeData?.kind ?? "office")
          : isMarkdownExt(entry.ext)
            ? "markdown"
            : isTextEditable
              ? "text"
              : "other";
    void window.veloom.files
      .setActiveCanvas(projectRoot, {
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
    officeData?.kind,
    projectRoot,
    revision,
  ]);

  // Handle external disk updates
  useEffect(() => {
    if (!fileChangedSignal || !sameWorkspacePath(fileChangedSignal.filePath, entry.path)) return;
    if (lastHandledSignalSeqRef.current === fileChangedSignal.seq) return;
    lastHandledSignalSeqRef.current = fileChangedSignal.seq;
    // Ignore file-watcher echo triggered by our own auto-save
    if (Date.now() - lastSelfSaveAtRef.current < 1600) return;
    if (dirtyRef.current) {
      setExternalConflict(true);
      return;
    }
    void loadContent(false, isOffice || isSheet).then((ok) => {
      if (ok) toast.info(t("cm.doc.syncedExternalUpdate"));
    });
  }, [fileChangedSignal, entry.path, isOffice, isSheet, loadContent, toast, t]);

  const handleTextSelection = useCallback(
    (selectedText: string) => {
      if (!active) return;
      void window.veloom.files
        .setActiveCanvas(projectRoot, {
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
      void window.veloom.files
        .setActiveCanvas(projectRoot, {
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

  const handleSheetRange = useCallback(
    (anchor: { range: string; previewText: string } | null) => {
      if (!active) return;
      void window.veloom.files
        .setActiveCanvas(projectRoot, {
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
      void window.veloom.files
        .setActiveCanvas(projectRoot, {
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: anchor?.kind ?? officeData?.kind ?? "office",
          pageNumber: anchor?.pageNumber,
          regionRect: anchor?.regionRect,
          paragraphIndex: anchor?.paragraphIndex,
          slideNumber: anchor?.slideNumber,
          slideBlockId: anchor?.slideBlockId,
          selectedText: anchor?.selectedText,
        })
        .catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name, officeData?.kind]
  );

  const fileActions = (
    <DocumentPreviewFileActions
      entry={entry}
      projectRoot={projectRoot}
      dirty={dirty}
      onOpenInSpace={onOpenInSpace}
      onOpenFileTree={onOpenFileTree}
      onReloadFromDisk={async () => {
        await loadContent(true);
      }}
    />
  );
  const mediaMeta = formatPreviewMediaMeta({
    entry,
    isImage,
    isVideo,
    isAudio,
    isSheet,
    imageData,
    spreadsheetData,
  });

  const handleSaveText = async (nextContent: string) => {
    if (deletedRef.current) return;
    if (retiredOrReloading()) throw new DOMException(t("cm.doc.switchedToDisk"), "AbortError");
    lastSelfSaveAtRef.current = Date.now();
    try {
      const saved = await window.veloom.files.writeText(
        entry.path,
        projectRoot,
        nextContent,
        revisionRef.current || revision
      );
      if (retiredOrReloading()) return;
      lastSelfSaveAtRef.current = Date.now();
      revisionRef.current = saved.revision;
      setRevision(saved.revision);
      setContent(nextContent);
      setExternalConflict(false);
    } catch (err) {
      lastSelfSaveAtRef.current = 0;
      throw err;
    }
  };

  const handleAcceptAiDraft = async (aiDraft: CanvasDraftRecord, nextContent: string) => {
    const expectedRevision = revisionRef.current || revision;
    const sequence = loadSequence.current;
    const res = await window.veloom.files.resolveDraft({
      draftId: aiDraft.draftId,
      status: "applied",
      projectRoot,
      nextContent,
      expectedRevision,
    });
    if (!res.ok) {
      // A failed apply did not write anything. A delayed watcher event may
      // still refer to another editor's change. Preserve any local draft.
      const disk = await window.veloom.files.readText(entry.path, projectRoot).catch(() => null);
      if (
        disk &&
        disk.revision !== expectedRevision &&
        sequence === loadSequence.current &&
        !retiredOrReloading() &&
        revisionRef.current === expectedRevision
      ) {
        if (dirtyRef.current) setExternalConflict(true);
        else {
          revisionRef.current = disk.revision;
          setRevision(disk.revision);
          setContent(disk.content);
        }
      }
      throw new Error(res.error);
    }
    lastSelfSaveAtRef.current = Date.now();
    if (sequence === loadSequence.current && !retiredOrReloading()) {
      if (res.revision) {
        revisionRef.current = res.revision;
        setRevision(res.revision);
      }
      setContent(nextContent);
      setExternalConflict(false);
    }
    await onRefreshDrafts?.();
  };

  const handleRejectAiDraft = async (draftId: string) => {
    const res = await window.veloom.files.resolveDraft({
      draftId,
      status: "rejected",
      projectRoot,
    });
    if (!res.ok) throw new Error(res.error);
    await onRefreshDrafts?.();
  };

  const handleRefineAiDraft = (aiDraft: CanvasDraftRecord, instruction: string) => {
    const refinePrompt = t("cm.doc.refineDraftPrompt", {
      path: entry.relativePath,
      original: aiDraft.originalText.slice(0, 320),
      replacement: aiDraft.replacement.slice(0, 420),
      instruction,
    });
    if (onInlineAiRewrite) {
      void onInlineAiRewrite({
        filePath: entry.path,
        label: t("cm.doc.refineLabel", { name: entry.name }),
        prompt: refinePrompt,
      });
    } else {
      onAskAiForSelection(refinePrompt);
    }
  };

  const handleAskSelectionRewrite = (prompt: string) => {
    if (onInlineAiRewrite) {
      void onInlineAiRewrite({
        filePath: entry.path,
        label: t("cm.doc.selectionRewriteLabel", { name: entry.name }),
        prompt,
      });
    } else {
      onAskAiForSelection(prompt);
    }
  };

  const hasOwnHeader =
    (isMap ||
      isChart ||
      isTextEditable ||
      (isOffice && Boolean(officeData)) ||
      (isSheet && Boolean(spreadsheetData))) &&
    !loading &&
    !errorText;

  return (
    <div ref={dpRootRef} className="dp-root" style={{ display: active ? "flex" : "none" }}>
      {!hasOwnHeader && (
        <DocumentPreviewHeader
          entry={entry}
          isSheet={isSheet}
          isVideo={isVideo}
          isAudio={isAudio}
          isImage={isImage}
          mediaMeta={mediaMeta}
          fileActions={fileActions}
        />
      )}

      {externalConflict && (
        <div className="disk-conflict-banner">
          <span>{t("cm.doc.externalConflictMsg")}</span>
          <div className="disk-conflict-actions">
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              disabled={diskReloadPending}
              onClick={() => void loadContent(true)}
            >
              {t("cm.doc.loadLatestDisk")}
            </button>
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={() => setExternalConflict(false)}
            >
              {t("cm.doc.keepCurrentEdits")}
            </button>
          </div>
        </div>
      )}

      <div className="dp-body" key={editorGeneration} inert={diskReloadPending}>
        {loading ? (
          <div className="dp-placeholder">{t("cm.doc.loadingFile")}</div>
        ) : errorText ? (
          <div className="dp-placeholder">
            <span>{t("cm.doc.readFailed", { message: errorText })}</span>
            <button type="button" className="btn-ghost mm-tool-btn" onClick={() => void loadContent()}>
              {t("cm.doc.reloadFile")}
            </button>
          </div>
        ) : isMap ? (
          <MindMapCanvas
            onReload={() => loadContent()}
            searchLocation={location?.kind === "mindmap" ? location : undefined}
            filePath={entry.path}
            relativePath={entry.relativePath}
            fileName={entry.name}
            projectRoot={projectRoot}
            rawContent={content}
            fileActions={fileActions}
            initialMode={initialMode === "preview" ? "read" : "edit"}
            autoSaveScope={tabAutoSaveScope}
            compact
            aiDrafts={fileDrafts}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
            onResolveAiDraft={async (draftId, accept, mergedJson) => {
              const expectedRevision = revisionRef.current || revision;
              const sequence = loadSequence.current;
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: accept ? "applied" : "rejected",
                projectRoot,
                nextContent: accept ? mergedJson : undefined,
                expectedRevision,
              });
              if (!res.ok) {
                if (accept) {
                  const disk = await window.veloom.files.readText(entry.path, projectRoot).catch(() => null);
                  if (
                    disk &&
                    disk.revision !== expectedRevision &&
                    sequence === loadSequence.current &&
                    !retiredOrReloading() &&
                    revisionRef.current === expectedRevision
                  ) {
                    if (dirtyRef.current) setExternalConflict(true);
                    else {
                      revisionRef.current = disk.revision;
                      setRevision(disk.revision);
                      setContent(disk.content);
                    }
                  }
                }
                throw new Error(res.error);
              }
              if (accept && mergedJson) {
                lastSelfSaveAtRef.current = Date.now();
                if (sequence === loadSequence.current && !retiredOrReloading()) {
                  if (res.revision) {
                    revisionRef.current = res.revision;
                    setRevision(res.revision);
                  }
                  setContent(mergedJson);
                  setExternalConflict(false);
                }
              }
              await onRefreshDrafts?.();
            }}
            onSave={handleSaveText}
            onDirtyChange={handleDirtyChange}
            onAnchorChange={handleMindMapAnchor}
            onSendSelectionToAi={(prompt) => onAskAiForSelection(prompt)}
            onAskAiForBranch={(prompt) => {
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: entry.path,
                  label: t("cm.doc.mindmapRewriteLabel", { name: entry.name }),
                  prompt,
                });
              } else {
                onAskAiForSelection(prompt);
              }
            }}
            onOpenLocalFile={onOpenLocalFile}
            onOpenWebUrl={onOpenWebUrl}
          />
        ) : isChart ? (
          <ChartPreviewCanvas
            fileName={entry.name}
            filePath={entry.path}
            relativePath={entry.relativePath}
            rawContent={content}
            compact
            fileActions={fileActions}
            onAnchorChange={(summary) => {
              if (!active) return;
              void window.veloom.files
                .setActiveCanvas(projectRoot, {
                  filePath: entry.path,
                  targetId: entry.relativePath,
                  title: entry.name,
                  kind: "spreadsheet",
                  selectedText: summary ?? undefined,
                  revision,
                })
                .catch(() => {});
            }}
            onAskAiForSelection={onAskAiForSelection}
          />
        ) : isSheet && csvSourceMode ? (
          <CodeFileEditor
            key={`${entry.path}:csv-src:${editorGeneration}`}
            value={content}
            fileName={entry.name}
            relativePath={entry.relativePath}
            filePath={entry.path}
            projectRoot={projectRoot}
            ext={entry.ext}
            compact
            initialMode="edit"
            autoSaveScope={tabAutoSaveScope}
            fileActions={fileActions}
            backLabel={t("cm.doc.backToTable")}
            onBack={() => {
              void (async () => {
                if (!(await flushAllAutoSaves(tabAutoSaveScope))) return;
                const ok = await loadContent(false, true);
                if (ok) setCsvSourceMode(false);
              })();
            }}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
            aiDrafts={fileDrafts}
            onAcceptAiDraft={handleAcceptAiDraft}
            onRejectAiDraft={handleRejectAiDraft}
            onRefineAiDraft={handleRefineAiDraft}
            onSave={handleSaveText}
            onDirtyChange={handleDirtyChange}
            onSelectionChange={(anchor) => handleTextSelection(anchor?.text ?? "")}
            onAskAiForSelection={handleAskSelectionRewrite}
          />
        ) : isSheet && spreadsheetData ? (
          <SpreadsheetPreview
            relativePath={entry.relativePath}
            fileName={entry.name}
            data={spreadsheetData}
            target={location?.kind === "spreadsheet" ? location : undefined}
            filePath={entry.path}
            projectRoot={projectRoot}
            onReloadFromDisk={() => {
              lastSelfSaveAtRef.current = Date.now();
              handleDirtyChange(false);
              return loadContent(false, true);
            }}
            compact
            fileActions={fileActions}
            extraToolbarItems={
              isCsvOrTsv
                ? [
                    {
                      id: "csv-source-edit",
                      label: t("cm.doc.sourceEdit"),
                      icon: <FileText size={14} />,
                      display: "pill",
                      priority: 8,
                      onSelect: () => {
                        void (async () => {
                          if (dirtyRef.current) {
                            const ok = await confirmAction({
                              title: t("sf.officeEdit.discardConfirmTitle"),
                              description: t("sf.officeEdit.discardConfirm"),
                              confirmLabel: t("sf.officeEdit.cancelDiscard"),
                              cancelLabel: t("sf.officeEdit.keepEditing"),
                              tone: "danger",
                            });
                            if (!ok) return;
                          }
                          const seq = ++loadSequence.current;
                          try {
                            const snap = await window.veloom.files.readText(entry.path, projectRoot);
                            if (seq !== loadSequence.current) return;
                            handleDirtyChange(false);
                            setContent(snap.content);
                            revisionRef.current = snap.revision;
                            setRevision(snap.revision);
                            setCsvSourceMode(true);
                          } catch (err) {
                            if (seq !== loadSequence.current) return;
                            toast.error(err instanceof Error ? err.message : String(err));
                          }
                        })();
                      },
                    },
                  ]
                : undefined
            }
            onRangeSelected={handleSheetRange}
            onAskAiForRange={onAskAiForSelection}
            onDirtyChange={handleDirtyChange}
          />
        ) : isOffice && officeData ? (
          <OfficeDocPreview
            relativePath={entry.relativePath}
            fileName={entry.name}
            filePath={entry.path}
            projectRoot={projectRoot}
            onReloadFromDisk={() => {
              lastSelfSaveAtRef.current = Date.now();
              handleDirtyChange(false);
              return loadContent(false, true);
            }}
            data={officeData}
            location={location}
            compact
            fileActions={fileActions}
            onAnchorChange={handleOfficeAnchor}
            onAskAi={onAskAiForSelection}
            onDirtyChange={handleDirtyChange}
          />
        ) : isImage && imageData ? (
          <div className="dp-image-view">
            <ImageZoomStage
              src={imageData.dataUrl}
              alt={entry.name}
              compact
              zoom={imageZoom}
              onZoomChange={setImageZoom}
            />
            <footer className="vl-viewer-statusbar">
              <span className="vl-viewer-statusbar-left">{mediaMeta || t("cm.doc.imageLabel")}</span>
              <span className="vl-viewer-statusbar-right">
                {t("cm.doc.zoomReadOnly", { percent: Math.round(imageZoom * 100) })}
              </span>
            </footer>
          </div>
        ) : isVideo || isAudio ? (
          <MediaPreviewStage
            kind={isVideo ? "video" : "audio"}
            projectRoot={projectRoot}
            filePath={entry.path}
            fileName={entry.name}
            statusLeft={mediaMeta || t(isVideo ? "cm.doc.videoLabel" : "sf.picker.kind.audio")}
            statusRight={t("cm.doc.readOnlyPreview")}
          />
        ) : isMarkdownDoc ? (
          <MarkdownEditor
            initialLine={location?.kind === "line" ? location.line : initialLine}
            lineSeq={lineSeq}
            lineLocation={location?.kind === "line" ? location : undefined}
            key={entry.path}
            value={content}
            documentTitle={entry.name}
            documentFilePath={entry.path}
            projectRoot={projectRoot}
            isMarkdown
            compact
            initialMode={initialMode}
            autoSaveScope={tabAutoSaveScope}
            fileActions={fileActions}
            aiDrafts={fileDrafts}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
            onAcceptAiDraft={handleAcceptAiDraft}
            onRejectAiDraft={handleRejectAiDraft}
            onRefineAiDraft={handleRefineAiDraft}
            onSave={handleSaveText}
            onDirtyChange={handleDirtyChange}
            onSelectionChange={handleTextSelection}
            onAskAiForSelection={(selected, instruction) => {
              const request = instruction
                ? t("cm.doc.rewriteWithInstruction", { instruction })
                : t("cm.doc.rewriteOptimize");
              const prompt = t("cm.doc.selectionRewritePrompt", {
                path: entry.relativePath,
                selected: selected.slice(0, 400),
                request,
              });
              handleAskSelectionRewrite(prompt);
            }}
            onOpenLocalFile={onOpenLocalFile}
            onOpenWebUrl={onOpenWebUrl}
          />
        ) : isTextEditable ? (
          <CodeFileEditor
            key={entry.path}
            value={content}
            fileName={entry.name}
            relativePath={entry.relativePath}
            filePath={entry.path}
            projectRoot={projectRoot}
            ext={entry.ext}
            compact
            initialMode={initialMode === "edit" || initialMode === "split" ? "edit" : "preview"}
            autoSaveScope={tabAutoSaveScope}
            initialLine={location?.kind === "line" ? location.line : initialLine}
            lineSeq={lineSeq}
            lineLocation={location?.kind === "line" ? location : undefined}
            fileActions={fileActions}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
            aiDrafts={fileDrafts}
            onAcceptAiDraft={handleAcceptAiDraft}
            onRejectAiDraft={handleRejectAiDraft}
            onRefineAiDraft={handleRefineAiDraft}
            onSave={handleSaveText}
            onDirtyChange={handleDirtyChange}
            onSelectionChange={(anchor) => handleTextSelection(anchor?.text ?? "")}
            onAskAiForSelection={handleAskSelectionRewrite}
          />
        ) : (
          <div className="dp-image-view">
            <div className="file-preview-body">{content}</div>
            <footer className="vl-viewer-statusbar">
              <span className="vl-viewer-statusbar-left">
                <FileText size={12} />
                <span>{entry.ext ? entry.ext.replace(/^\./, "").toUpperCase() : t("cm.att.typeFile")}</span>
              </span>
              <span className="vl-viewer-statusbar-right">{t("cm.doc.readOnlyPreview")}</span>
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}
