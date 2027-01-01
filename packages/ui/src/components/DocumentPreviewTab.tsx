import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  PromptAttachment,
  SearchLocation,
  SpreadsheetPreviewData,
} from "@veloom/shared";
import { isChartFileName, isMarkdownExt, isMindMapFileName } from "@veloom/shared/AttachmentTypes.js";
import { buildLocalMediaUrl, isAudioMediaExt, isVideoMediaExt } from "@veloom/shared/MediaPortals.js";
import { sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { PencilLine } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { applyWorkbenchDraft } from "./ApplyWorkbenchDraft.js";
import { type AutoSaveScope, flushAllAutoSaves, registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import {
  DocumentPreviewFileActions,
  DocumentPreviewHeader,
  formatPreviewMediaMeta,
} from "./DocumentPreviewHeader.js";
import { DocumentPreviewStage } from "./DocumentPreviewStage.js";
import { canReviewDraftFile, clearEditorDraft } from "./EditorDrafts.js";
import {
  inspectZipEntriesSafe,
  isArchiveFileExt,
  isExtendedImageExt,
  isExtendedOfficeDocExt,
  isExtendedSpreadsheetExt,
  type ZipArchivePreviewData,
} from "./ExtraFormatTypes.js";
import { publishFileChanged } from "./FileChangeBus.js";
import { useFloatingToast } from "./FloatingToast.js";
import { ImageAnnotateLightbox } from "./ImageAnnotateLightbox.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import {
  buildMediaTranscribeToolbarItems,
  isTranscribableMediaExt,
  useMediaTranscribeRunner,
} from "./MediaTranscribeActions.js";
import { OfficeDraftBanner } from "./OfficeDraftBanner.js";
import type { ActivePreviewSelectionScope } from "./ScopedPreviewSelection.js";
import {
  matchesDeletedPath,
  observeHiddenMediaPause,
  pauseMediaElementsIn,
  subscribeProjectFileDeleted,
} from "./SpaceViewHelpers.js";
import { useDocumentCanvasSync } from "./UseDocumentCanvasSync.js";
import { useDocumentFreshnessSync } from "./UseDocumentFreshnessSync.js";
import { useDocumentPreviewSelection } from "./UseDocumentPreviewSelection.js";
import { usePreviewTransferSync } from "./UseWorkbenchDockSync.js";

interface DocumentPreviewTabProps {
  projectId?: string | null;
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
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void | boolean | Promise<void | boolean>;
  onAttachImageToChat?: (attachment: PromptAttachment) => void | boolean | Promise<void | boolean>;
  onRegisterActivePreviewSelection?: (selection: ActivePreviewSelectionScope | null) => void;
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
  projectId = null,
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
  onAttachFileToChat,
  onAttachImageToChat,
  onRegisterActivePreviewSelection,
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
  const [zipData, setZipData] = useState<ZipArchivePreviewData | null>(null);
  const [imageZoom, setImageZoom] = useState(1);
  const [annotateOpen, setAnnotateOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [externalConflict, setExternalConflict] = useState(false);
  const revisionRef = useRef("");
  const officeRevisionRef = useRef("");
  const sheetRevisionRef = useRef("");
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
  const isSheet = isExtendedSpreadsheetExt(entry.ext);
  const isOffice = isExtendedOfficeDocExt(entry.ext);
  const isArchive = isArchiveFileExt(entry.ext);
  const isSvg = entry.ext.toLowerCase() === ".svg";
  const isImage = !isSvg && isExtendedImageExt(entry.ext);
  const isHeic = entry.ext.toLowerCase() === ".heic" || entry.ext.toLowerCase() === ".heif";
  const streamedImageUrl = isImage && !isHeic ? buildLocalMediaUrl(projectRoot, entry.path) : null;
  const resolvedImageSrc = isHeic ? (imageData?.dataUrl ?? null) : streamedImageUrl;
  const isVideo = isVideoMediaExt(entry.ext);
  const isAudio = isAudioMediaExt(entry.ext);
  const isTranscribableMedia = isVideo || isAudio || isTranscribableMediaExt(entry.ext);
  const transcribeRunner = useMediaTranscribeRunner({
    projectId,
    projectRoot,
    onCreatedMarkdown: (mdPath) => {
      publishFileChanged(mdPath);
      onOpenLocalFile?.(mdPath);
    },
    onRefreshedFiles: () => publishFileChanged(entry.path),
  });
  const mediaToolbarItems = isTranscribableMedia
    ? buildMediaTranscribeToolbarItems({ runner: transcribeRunner, filePath: entry.path, t })
    : isImage && resolvedImageSrc && onAttachImageToChat
      ? [
          {
            id: "image-annotate",
            label: t("cm.annotate.askWithAnnotations"),
            icon: <PencilLine size={14} />,
            display: "pill" as const,
            priority: 10,
            onSelect: () => setAnnotateOpen(true),
          },
        ]
      : undefined;
  const isTextEditable =
    !isMap &&
    !isChart &&
    !isSheet &&
    !isOffice &&
    !isArchive &&
    !isImage &&
    !isVideo &&
    canReviewDraftFile(entry.ext);
  const isMarkdownDoc = isTextEditable && isMarkdownExt(entry.ext);

  const dirtyChangeRef = useRef(onDirtyChange);
  dirtyChangeRef.current = onDirtyChange;
  const handleDirtyChange = useCallback((nextDirty: boolean) => {
    dirtyRef.current = nextDirty;
    setDirty(nextDirty);
    dirtyChangeRef.current?.(nextDirty);
  }, []);

  const tabAutoSaveScope: AutoSaveScope = `workbench:${entry.path}`;
  usePreviewTransferSync(entry, dpRootRef, initialMode, undefined, loading);
  const isManualDirtyEditor = isOffice || (isSheet && !csvSourceMode);
  // A new file anchor can switch preview mode or replace the loaded sheet window.
  // Defer that jump until the current editor has saved or discarded its changes.
  const [displayLocation, setDisplayLocation] = useState(location);
  useEffect(() => {
    if (!isManualDirtyEditor || !dirty) setDisplayLocation(location);
  }, [dirty, isManualDirtyEditor, location]);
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
        const files = getVeloomClient().files;
        if (isMap || isChart || isTextEditable) {
          const res = await files.readText(entry.path, projectRoot);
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
          const data = await files.readSpreadsheet(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return false;
          const csvSnap = isCsvOrTsv
            ? csvSourceModeRef.current
              ? await files.readText(entry.path, projectRoot)
              : await files.readText(entry.path, projectRoot).catch(() => null)
            : null;
          if (sequence !== loadSequence.current) return false;
          if (replaceEditor) {
            if (isCsvOrTsv) clearEditorDraft(entry.path, "md");
            setEditorGeneration(++diskGeneration.current);
            handleDirtyChange(false);
            setExternalConflict(false);
          }
          setSpreadsheetData(data);
          sheetRevisionRef.current = data.revision ?? "";
          if (csvSnap) {
            setContent(csvSnap.content);
            revisionRef.current = csvSnap.revision;
            setRevision(csvSnap.revision);
          }
          setOfficeData(null);
          setImageData(null);
        } else if (isOffice) {
          const data = await files.readOfficePreview(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return false;
          if (replaceEditor) {
            setEditorGeneration(++diskGeneration.current);
            handleDirtyChange(false);
            setExternalConflict(false);
          }
          setOfficeData(data);
          officeRevisionRef.current = data.revision ?? "";
          setSpreadsheetData(null);
          setImageData(null);
        } else if (isImage) {
          if (isHeic) {
            const data = await files.readImageDataUrl(entry.path, projectRoot);
            if (sequence !== loadSequence.current) return false;
            setImageData(data);
          } else {
            setImageData(null);
          }
          setSpreadsheetData(null);
          setOfficeData(null);
          setZipData(null);
        } else if (isArchive) {
          const data = await inspectZipEntriesSafe(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return false;
          setZipData(data);
          setSpreadsheetData(null);
          setOfficeData(null);
          setImageData(null);
        } else if (isVideo || isAudio) {
          setSpreadsheetData(null);
          setOfficeData(null);
          setImageData(null);
          setZipData(null);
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
      isArchive,
      isAudio,
      isHeic,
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

  const {
    handleTextSelection,
    handleMindMapAnchor,
    handleChartAnchor,
    handleSheetRange,
    handleOfficeAnchor,
  } = useDocumentCanvasSync({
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
    officeKind: officeData?.kind,
  });

  const {
    handleSendMindMapSelection,
    handleAskAiScoped,
    handleTrackedMindMapAnchor,
    handleTrackedSheetRange,
    handleTrackedOfficeAnchor,
    handleTrackedChartAnchor,
    handleAskAiForChart,
  } = useDocumentPreviewSelection({
    active,
    entry,
    onAttachFileToChat,
    onAskAiForSelection,
    onRegisterActivePreviewSelection,
    handleMindMapAnchor,
    handleChartAnchor,
    handleSheetRange,
    handleOfficeAnchor,
  });

  useDocumentFreshnessSync({
    active,
    entryPath: entry.path,
    projectRoot,
    isTextBased: isMap || isChart || isTextEditable,
    isOffice,
    isSheet,
    isCsvOrTsv,
    csvSourceMode,
    dirtyRef,
    revisionRef,
    officeRevisionRef,
    sheetRevisionRef,
    fileChangedSignal,
    loadContent,
    setExternalConflict,
    onSyncedToast: () => toast.info(t("cm.doc.syncedExternalUpdate")),
  });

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
    isArchive,
    imageData,
    spreadsheetData,
    zipData,
  });

  const handleSaveText = async (nextContent: string) => {
    if (deletedRef.current) return;
    if (retiredOrReloading()) throw new DOMException(t("cm.doc.switchedToDisk"), "AbortError");
    const saved = await getVeloomClient().files.writeText(
      entry.path,
      projectRoot,
      nextContent,
      revisionRef.current || revision
    );
    if (retiredOrReloading()) return;
    revisionRef.current = saved.revision;
    setRevision(saved.revision);
    setContent(nextContent);
    setExternalConflict(false);
  };

  const syncDiskAfterFailedApply = async (expectedRevision: string, sequence: number) => {
    const disk = await getVeloomClient()
      .files.readText(entry.path, projectRoot)
      .catch(() => null);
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
  };

  const handleAcceptAiDraft = async (aiDraft: CanvasDraftRecord, nextContent: string) => {
    const expectedRevision = revisionRef.current || revision;
    const sequence = loadSequence.current;
    const res = await getVeloomClient().files.resolveDraft({
      draftId: aiDraft.draftId,
      status: "applied",
      projectRoot,
      nextContent,
      expectedRevision,
    });
    if (!res.ok) {
      await syncDiskAfterFailedApply(expectedRevision, sequence);
      throw new Error(res.error);
    }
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
    const res = await getVeloomClient().files.resolveDraft({
      draftId,
      status: "rejected",
      projectRoot,
    });
    if (!res.ok) throw new Error(res.error);
    await onRefreshDrafts?.();
  };

  const handleResolveMindMapAiDraft = async (draftId: string, accept: boolean, mergedJson?: string) => {
    const expectedRevision = revisionRef.current || revision;
    const sequence = loadSequence.current;
    const res = await getVeloomClient().files.resolveDraft({
      draftId,
      status: accept ? "applied" : "rejected",
      projectRoot,
      nextContent: accept ? mergedJson : undefined,
      expectedRevision,
    });
    if (!res.ok) {
      if (accept) await syncDiskAfterFailedApply(expectedRevision, sequence);
      throw new Error(res.error);
    }
    if (accept && mergedJson) {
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

  const handleAskMindMapBranch = (prompt: string) => {
    if (onInlineAiRewrite) {
      void onInlineAiRewrite({
        filePath: entry.path,
        label: t("cm.doc.mindmapRewriteLabel", { name: entry.name }),
        prompt,
      });
    } else {
      onAskAiForSelection(prompt);
    }
  };

  const handleReloadAfterEdit = () => {
    handleDirtyChange(false);
    return loadContent(false, true);
  };

  const handleApplyOfficeDraft = async (aiDraft: CanvasDraftRecord) => {
    const res = await applyWorkbenchDraft(aiDraft, projectRoot, dirtyRef.current);
    if (!res) return;
    if (!res.ok) {
      toast.error(res.error || t("dr.pane.applyDraftFailed"));
      return;
    }
    toast.success(t("dr.pane.applyDraftOk", { target: res.copyPath ?? aiDraft.targetId }));
    if (!res.copyPath) {
      if (dirtyRef.current) setExternalConflict(true);
      else await loadContent(false, true);
    }
    await onRefreshDrafts?.();
  };

  const handleExitCsvSourceMode = () => {
    void (async () => {
      if (!(await flushAllAutoSaves(tabAutoSaveScope))) return;
      const ok = await loadContent(false, true);
      if (ok) setCsvSourceMode(false);
    })();
  };

  const handleEnterCsvSourceMode = () => {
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
        const snap = await getVeloomClient().files.readText(entry.path, projectRoot);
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
          isArchive={isArchive}
          mediaMeta={mediaMeta}
          extraToolbarItems={mediaToolbarItems}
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

      {(isOffice || (isSheet && !csvSourceMode)) && (
        <OfficeDraftBanner
          projectRoot={projectRoot}
          drafts={fileDrafts}
          includeTextDrafts={isCsvOrTsv && !csvSourceMode}
          onSwitchToSource={isCsvOrTsv && !csvSourceMode ? handleEnterCsvSourceMode : undefined}
          onApplyDraft={(draft) =>
            handleApplyOfficeDraft(draft).catch((err) => {
              toast.error(err instanceof Error ? err.message : String(err));
            })
          }
          onRejectDraft={(id) =>
            handleRejectAiDraft(id).catch((err) => {
              toast.error(err instanceof Error ? err.message : String(err));
            })
          }
        />
      )}

      <div className="dp-body" key={editorGeneration} inert={diskReloadPending}>
        <DocumentPreviewStage
          projectId={projectId}
          projectRoot={projectRoot}
          entry={entry}
          initialMode={initialMode}
          initialLine={initialLine}
          lineSeq={lineSeq}
          location={isManualDirtyEditor && dirty ? displayLocation : location}
          loading={loading}
          errorText={errorText}
          content={content}
          spreadsheetData={spreadsheetData}
          officeData={officeData}
          imageData={imageData}
          imageSrc={resolvedImageSrc}
          zipData={zipData}
          imageZoom={imageZoom}
          onImageZoomChange={setImageZoom}
          editorGeneration={editorGeneration}
          isMap={isMap}
          isChart={isChart}
          isSheet={isSheet}
          isCsvOrTsv={isCsvOrTsv}
          csvSourceMode={csvSourceMode}
          isOffice={isOffice}
          isArchive={isArchive}
          isImage={isImage}
          isVideo={isVideo}
          isAudio={isAudio}
          isTextEditable={isTextEditable}
          isMarkdownDoc={isMarkdownDoc}
          tabAutoSaveScope={tabAutoSaveScope}
          fileActions={fileActions}
          mediaMeta={mediaMeta}
          fileDrafts={fileDrafts}
          inlineAiStatus={inlineAiStatus}
          onOpenInlineAiReply={onOpenInlineAiReply}
          onRetryLoad={() => loadContent()}
          onReloadAfterEdit={handleReloadAfterEdit}
          onResolveMindMapAiDraft={handleResolveMindMapAiDraft}
          onSaveText={handleSaveText}
          onDirtyChange={handleDirtyChange}
          onMindMapAnchor={handleTrackedMindMapAnchor}
          onChartAnchorChange={handleTrackedChartAnchor}
          onSheetRange={handleTrackedSheetRange}
          onOfficeAnchor={handleTrackedOfficeAnchor}
          onTextSelection={handleTextSelection}
          onAskAiForSelection={isChart ? handleAskAiForChart : onAskAiForSelection}
          onSendMindMapSelection={handleSendMindMapSelection}
          onAskAiScoped={handleAskAiScoped}
          onAskMindMapBranch={handleAskMindMapBranch}
          onAskSelectionRewrite={handleAskSelectionRewrite}
          onAcceptAiDraft={handleAcceptAiDraft}
          onRejectAiDraft={handleRejectAiDraft}
          onRefineAiDraft={handleRefineAiDraft}
          onExitCsvSourceMode={handleExitCsvSourceMode}
          onEnterCsvSourceMode={handleEnterCsvSourceMode}
          onRefreshFiles={() => publishFileChanged(entry.path)}
          onOpenLocalFile={onOpenLocalFile}
          onOpenWebUrl={onOpenWebUrl}
        />
      </div>
      {annotateOpen && resolvedImageSrc && onAttachImageToChat && (
        <ImageAnnotateLightbox
          src={resolvedImageSrc}
          alt={entry.name}
          mode="inspect"
          mimeType={imageData?.mimeType ?? "image/png"}
          onClose={() => setAnnotateOpen(false)}
          onAskWithAnnotations={(result) => {
            void onAttachImageToChat({
              id: `annotated-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              kind: "image",
              name: entry.name,
              dataBase64: result.dataBase64,
              mimeType: result.mimeType,
              size: result.size,
            });
            setAnnotateOpen(false);
          }}
        />
      )}
    </div>
  );
}
