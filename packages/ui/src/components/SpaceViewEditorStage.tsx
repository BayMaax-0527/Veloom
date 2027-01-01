import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  ProjectRecord,
  SearchLocation,
  SpreadsheetPreviewData,
} from "@veloom/shared";
import { isChartFileName, isMarkdownExt, isTextReviewableExt } from "@veloom/shared/AttachmentTypes.js";
import { sanitizeMindMapWebUrl } from "@veloom/shared/Mindmap.js";
import { applyTextReplacement } from "@veloom/shared/TextDrafts.js";
import {
  basenameWorkspacePath,
  joinWorkspacePath,
  relativeWorkspacePath,
  resolvePathWithinRoot,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import { AppWindow, ArrowLeft, ExternalLink, EyeOff, FileText, MessageSquare } from "lucide-react";
import React from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { applyWorkbenchDraft } from "./ApplyWorkbenchDraft.js";
import { flushAllAutoSaves, registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ChartPreviewCanvas } from "./charts/ChartPreviewCanvas.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { canReviewDraftFile } from "./EditorDrafts.js";
import { isArchiveFileExt, isExtendedImageExt } from "./ExtraFormatTypes.js";
import type { FileMenuItem } from "./FileActionMenu.js";
import {
  CodeFileEditor,
  MarkdownEditor,
  MindMapCanvas,
  OfficeDocPreview,
  SpreadsheetPreview,
} from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import {
  buildMediaTranscribeToolbarItems,
  isTranscribableMediaExt,
  useMediaTranscribeRunner,
} from "./MediaTranscribeActions.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import { OfficeDraftBanner } from "./OfficeDraftBanner.js";
import type { PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";
import { SpaceCsvDraftBanner } from "./SpaceCsvDraftBanner.js";
import { SpaceExtraFormatStage, SpaceExtraFormatToolbar } from "./SpaceExtraFormatStage.js";
import {
  type CanvasAnchor,
  classifyFileEntry,
  fileQuestion,
  matchesDeletedPath,
  observeHiddenMediaPause,
  pauseMediaElementsIn,
  type SpaceAskAiHandler,
  subscribeProjectFileDeleted,
} from "./SpaceViewHelpers.js";

export type { SpaceAskAiHandler };

export interface SpaceEditorDetachContext {
  isManualDirtyEditor: boolean;
  isDirty: boolean;
  initialMode: MarkdownEditorMode;
  targetLine?: number;
  location?: SearchLocation;
}

interface SpaceViewEditorStageProps {
  project: ProjectRecord;
  openFile: FileEntry;
  active: boolean;
  fileContent: string;
  revision: string;
  initialEditorMode: MarkdownEditorMode;
  location?: SearchLocation;
  lineSeq?: number;
  spreadsheetData: SpreadsheetPreviewData | null;
  officeData: OfficePreviewData | null;
  mediaZoom: number;
  externalConflict: boolean;
  onExternalConflict?: () => void;
  statusMessage: string | null;
  fileDrafts: CanvasDraftRecord[];
  inlineAiStatus: DocumentAiStatus | null;
  getSelectedAnchor: () => CanvasAnchor | undefined;
  onReturnToDirectory: () => void;
  onMoveToDetachedWindow?: (context: SpaceEditorDetachContext) => void;
  onManualDirtyEditorChange?: (isManual: boolean) => void;
  onReloadFromDisk: (preserveDraft?: boolean) => Promise<boolean>;
  onMarkSelfSave?: (active?: boolean) => void;
  onDismissConflict: () => void;
  onChangeMediaZoom: React.Dispatch<React.SetStateAction<number>>;
  onUpdateSavedContent: (
    nextContent: string,
    nextRevision: string | undefined,
    message?: string | null
  ) => void;
  onStatusMessage: (message: string | null) => void;
  onDirtyChange: (dirty: boolean) => void;
  onRecordAnchor: (value: CanvasAnchor) => void;
  onHandleOfficeAnchor: (anchor: OfficeAnchorPayload | null) => void;
  onOpenLocalEntry: (entry: FileEntry, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
  onRefreshDrafts?: () => Promise<void>;
  onRefreshFiles: () => Promise<void>;
  onAskAiInChat: SpaceAskAiHandler;
  onInlineAiRewrite?: (payload: {
    filePath: string;
    label: string;
    prompt: string;
  }) => Promise<{ requestId: string; sessionId: string } | null>;
  onOpenInlineAiReply?: (filePath: string) => void;
  onOpenFullChat?: (promptText: string, filePath?: string) => void;
}

export function SpaceViewEditorStage({
  project,
  openFile,
  active,
  fileContent,
  revision,
  initialEditorMode,
  location,
  lineSeq,
  spreadsheetData,
  officeData,
  mediaZoom,
  externalConflict,
  onExternalConflict,
  statusMessage,
  fileDrafts,
  inlineAiStatus,
  getSelectedAnchor,
  onReturnToDirectory,
  onMoveToDetachedWindow,
  onManualDirtyEditorChange,
  onReloadFromDisk,
  onMarkSelfSave,
  onDismissConflict,
  onChangeMediaZoom,
  onUpdateSavedContent,
  onStatusMessage,
  onDirtyChange,
  onRecordAnchor,
  onHandleOfficeAnchor,
  onOpenLocalEntry,
  onOpenWebUrl,
  onRefreshDrafts,
  onRefreshFiles,
  onAskAiInChat,
  onInlineAiRewrite,
  onOpenInlineAiReply,
  onOpenFullChat,
}: SpaceViewEditorStageProps) {
  const { t } = useT();
  const projectRoot = project.path;
  const revisionRef = React.useRef(revision);
  revisionRef.current = revision;
  const reloading = React.useRef(false);
  const deletedRef = React.useRef(false);
  const stageRootRef = React.useRef<HTMLDivElement | null>(null);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  React.useEffect(() => {
    if (!active) pauseMediaElementsIn(stageRootRef.current);
  }, [active]);
  React.useEffect(() => observeHiddenMediaPause(() => stageRootRef.current), []);
  const [diskReloadPending, setDiskReloadPending] = React.useState(false);
  const [localDraftConflict, setLocalDraftConflict] = React.useState(false);
  const prevLocationRef = React.useRef<SearchLocation | undefined>(undefined);
  const derivedLineSeqRef = React.useRef(0);
  if (location !== prevLocationRef.current) {
    prevLocationRef.current = location;
    if (location?.kind === "line" || location?.kind === "audio") derivedLineSeqRef.current += 1;
  }
  const effectiveLine = location?.kind === "line" ? location.line : undefined;
  const effectiveLineSeq = lineSeq ?? (derivedLineSeqRef.current > 0 ? derivedLineSeqRef.current : undefined);
  const transcribeRunner = useMediaTranscribeRunner({
    projectId: project.id,
    projectRoot,
    onRefreshedFiles: onRefreshFiles,
    onCreatedMarkdown: (mdPath) => handleOpenLocalFilePath(mdPath),
  });
  const isCsvOrTsv = openFile.ext.toLowerCase() === ".csv" || openFile.ext.toLowerCase() === ".tsv";
  const [csvSourceMode, setCsvSourceMode] = React.useState(false);
  const [annotateImageOpen, setAnnotateImageOpen] = React.useState(false);
  const [stageDirty, setStageDirty] = React.useState(false);
  const csvSourceActive = Boolean(isCsvOrTsv && csvSourceMode);
  const kind = classifyFileEntry(openFile);
  const isChart = isChartFileName(openFile.name);
  const isSvg = openFile.ext.toLowerCase() === ".svg";
  const isArchive = isArchiveFileExt(openFile.ext);
  const isWorkspaceImage = !isSvg && kind === "media" && isExtendedImageExt(openFile.ext);
  const isManualDirtyEditor = kind === "office" || (kind === "spreadsheet" && !csvSourceActive);
  // Mirror DocumentPreviewTab: defer location jumps while dirty in Office/Spreadsheet edit mode.
  const [displayLocation, setDisplayLocation] = React.useState(location);
  React.useEffect(() => {
    if (!isManualDirtyEditor || !stageDirty) setDisplayLocation(location);
  }, [stageDirty, isManualDirtyEditor, location]);
  const editorDirtyRef = React.useRef(false);
  const manualDirtyRef = React.useRef(false);
  const recordMindMapAnchor = React.useCallback<React.ComponentProps<typeof MindMapCanvas>["onAnchorChange"]>(
    (anchor) =>
      onRecordAnchor({
        mindmapNodeId: anchor?.nodeId,
        mindmapNodePath: anchor?.nodePath,
        selectedText: anchor?.summary,
      }),
    [onRecordAnchor]
  );
  const reportDirty = React.useCallback(
    (dirty: boolean) => {
      editorDirtyRef.current = dirty;
      manualDirtyRef.current = isManualDirtyEditor && dirty;
      setStageDirty(dirty);
      onDirtyChange(dirty);
    },
    [isManualDirtyEditor, onDirtyChange]
  );
  React.useEffect(() => {
    return subscribeProjectFileDeleted((detail) => {
      if (!sameWorkspacePath(detail.root, projectRoot) || !matchesDeletedPath(openFile.path, detail)) return;
      deletedRef.current = true;
      manualDirtyRef.current = false;
      reportDirty(false);
    });
  }, [openFile.path, projectRoot, reportDirty]);

  React.useEffect(() => {
    onManualDirtyEditorChange?.(isManualDirtyEditor);
    return () => onManualDirtyEditorChange?.(false);
  }, [isManualDirtyEditor, onManualDirtyEditorChange]);

  React.useEffect(() => {
    if (!isManualDirtyEditor) {
      manualDirtyRef.current = false;
      return;
    }
    return registerAutoSaveFlush(
      () => Promise.resolve(deletedRef.current || !manualDirtyRef.current),
      "space"
    );
  }, [isManualDirtyEditor]);
  const editable =
    !isChart &&
    !isArchive &&
    (canReviewDraftFile(openFile.ext) || isTextReviewableExt(openFile.ext)) &&
    kind !== "mindmap" &&
    kind !== "office" &&
    kind !== "spreadsheet" &&
    (isSvg || kind !== "media");
  const isMarkdownFile = editable && isMarkdownExt(openFile.ext);
  const hasDocumentToolbar =
    isChart ||
    kind === "mindmap" ||
    editable ||
    (kind === "office" && Boolean(officeData)) ||
    (kind === "spreadsheet" && Boolean(spreadsheetData));

  async function saveText(content: string) {
    if (deletedRef.current) return;
    // A retired editor must not save its buffer against the revision the user chose to load.
    if (reloading.current) throw new DOMException(t("sf.stage.switchedToDisk"), "AbortError");
    onMarkSelfSave?.(true);
    try {
      const saved = await getVeloomClient().files.writeText(
        openFile.path,
        project.path,
        content,
        revisionRef.current
      );
      if (reloading.current) return;
      onMarkSelfSave?.(true);
      revisionRef.current = saved.revision;
      onUpdateSavedContent(content, saved.revision);
      if (kind !== "mindmap") await onRefreshFiles();
    } catch (err) {
      onMarkSelfSave?.(false);
      throw err;
    }
  }

  const retiredOrReloading = () => reloading.current || !mountedRef.current;

  async function applyAiDraftContent(draftId: string, nextContent: string, successMessage?: string) {
    if (retiredOrReloading()) throw new DOMException(t("sf.stage.switchedToDisk"), "AbortError");
    const expectedRevision = revisionRef.current || revision;
    onMarkSelfSave?.(true);
    let res: { ok: boolean; error?: string; revision?: string };
    try {
      res = await getVeloomClient().files.resolveDraft({
        draftId,
        status: "applied",
        projectRoot: project.path,
        nextContent,
        expectedRevision,
      });
    } catch (err) {
      onMarkSelfSave?.(false);
      throw err;
    }
    if (!res.ok) {
      onMarkSelfSave?.(false);
      const disk = await getVeloomClient()
        .files.readText(openFile.path, project.path)
        .catch(() => null);
      if (
        disk &&
        disk.revision !== expectedRevision &&
        !retiredOrReloading() &&
        (revisionRef.current || revision) === expectedRevision
      ) {
        if (editorDirtyRef.current) {
          if (onExternalConflict) onExternalConflict();
          else setLocalDraftConflict(true);
        } else {
          revisionRef.current = disk.revision;
          setLocalDraftConflict(false);
          onUpdateSavedContent(disk.content, disk.revision);
        }
      }
      throw new Error(res.error);
    }
    onMarkSelfSave?.(true);
    if (!retiredOrReloading()) {
      if (res.revision) revisionRef.current = res.revision;
      setLocalDraftConflict(false);
      onUpdateSavedContent(nextContent, res.revision, successMessage);
    }
    await onRefreshDrafts?.();
    if (csvSourceActive) await onRefreshFiles();
  }

  async function handleAcceptAiDraft(
    aiDraft: CanvasDraftRecord,
    nextContent: string,
    successMessage?: string
  ) {
    await applyAiDraftContent(aiDraft.draftId, nextContent, successMessage);
  }

  async function handleRejectAiDraft(draftId: string) {
    const res = await getVeloomClient().files.resolveDraft({
      draftId,
      status: "rejected",
      projectRoot: project.path,
    });
    if (!res.ok) throw new Error(res.error);
    await onRefreshDrafts?.();
  }

  async function enterCsvSourceEdit() {
    if (editorDirtyRef.current || manualDirtyRef.current) {
      const ok = await confirmAction({
        title: t("sf.officeEdit.discardConfirmTitle"),
        description: t("sf.officeEdit.discardConfirm"),
        confirmLabel: t("sf.officeEdit.cancelDiscard"),
        cancelLabel: t("sf.officeEdit.keepEditing"),
        tone: "danger",
      });
      if (!ok) return;
    }
    try {
      const snap = await getVeloomClient().files.readText(openFile.path, project.path);
      if (!mountedRef.current) return;
      manualDirtyRef.current = false;
      reportDirty(false);
      revisionRef.current = snap.revision;
      onUpdateSavedContent(snap.content, snap.revision);
      setCsvSourceMode(true);
    } catch (err) {
      if (!mountedRef.current) return;
      onStatusMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAcceptCsvDraftInTable(aiDraft: CanvasDraftRecord) {
    if (editorDirtyRef.current || manualDirtyRef.current) {
      onStatusMessage(t("dr.draft.unsaved"));
      return;
    }
    try {
      const snap = await getVeloomClient().files.readText(openFile.path, project.path);
      if (!mountedRef.current) return;
      revisionRef.current = snap.revision;
      const nextContent = applyTextReplacement(snap.content, aiDraft.originalText, aiDraft.replacement);
      await applyAiDraftContent(aiDraft.draftId, nextContent, t("sf.stage.codeDraftAccepted"));
      await onReloadFromDisk(true);
      await onRefreshFiles();
    } catch (err) {
      if (!mountedRef.current) return;
      onStatusMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleApplyOfficeDraft(aiDraft: CanvasDraftRecord) {
    const res = await applyWorkbenchDraft(aiDraft, project.path, manualDirtyRef.current);
    if (!res) return;
    if (!res.ok) {
      onStatusMessage(res.error || t("dr.pane.applyDraftFailed"));
      return;
    }
    if (res.copyPath) onStatusMessage(t("dr.pane.applyDraftOk", { target: res.copyPath }));
    else if (!manualDirtyRef.current) {
      onMarkSelfSave?.(true);
      await onReloadFromDisk(true);
    }
    await onRefreshDrafts?.();
    await onRefreshFiles();
  }

  function handleRefineAiDraft(aiDraft: CanvasDraftRecord, instruction: string) {
    const refinePrompt = buildRefineDraftPrompt(aiDraft, instruction);
    if (onInlineAiRewrite) {
      void onInlineAiRewrite({
        filePath: openFile.path,
        label: t("sf.stage.refineLabel", { name: openFile.name }),
        prompt: refinePrompt,
      });
    } else {
      onAskAiInChat(refinePrompt, openFile.path);
    }
  }

  function handleSelectionRewrite(prompt: string) {
    if (onInlineAiRewrite) {
      void onInlineAiRewrite({
        filePath: openFile.path,
        label: t("sf.stage.selectionRewriteLabel", { name: openFile.name }),
        prompt,
      });
    } else {
      onAskAiInChat(prompt, openFile.path);
    }
  }

  async function reloadDiskVersion() {
    if (reloading.current) return;
    reloading.current = true;
    setDiskReloadPending(true);
    let replaced = false;
    try {
      replaced = await onReloadFromDisk();
      if (replaced) setLocalDraftConflict(false);
    } finally {
      // A successful reload mounts a new editor. Keep saves from this one blocked.
      if (!replaced) {
        reloading.current = false;
        setDiskReloadPending(false);
      }
    }
  }

  function askAboutFile(handler: SpaceAskAiHandler, selectedText?: string) {
    const anchor = getSelectedAnchor();
    handler(fileQuestion(openFile, selectedText ? { ...anchor, selectedText } : anchor), openFile.path);
  }

  function sendOpenFileToAi(nodeIds?: string[], docScope?: PromptAttachmentDocScope) {
    const scopedNodes = nodeIds && nodeIds.length > 0 ? nodeIds : undefined;
    const sourceLabel = scopedNodes
      ? t("sf.stage.selectedBranchLabel", { name: openFile.name, count: scopedNodes.length })
      : docScope?.label
        ? `${openFile.name} · ${docScope.label}`
        : openFile.name;
    onAskAiInChat("", openFile.path, { nodeIds: scopedNodes, docScope, sourceLabel });
  }

  function handleOpenWebUrl(url: string) {
    const safeUrl = sanitizeMindMapWebUrl(url);
    if (!safeUrl) return;
    if (onOpenWebUrl) {
      onOpenWebUrl(safeUrl);
      return;
    }
    window.dispatchEvent(new CustomEvent("veloom:open-web-url", { detail: { url: safeUrl } }));
  }

  function handleOpenLocalFilePath(p: string, line?: number, loc?: SearchLocation) {
    const effectiveLocation: SearchLocation | undefined =
      loc ?? (line && line >= 1 ? { kind: "line", line, column: 1 } : undefined);
    const resolvedWithin = projectRoot ? resolvePathWithinRoot(p, projectRoot, projectRoot, false) : null;
    if (projectRoot && resolvedWithin) {
      const rel = relativeWorkspacePath(resolvedWithin, projectRoot) ?? "";
      const canonicalPath = joinWorkspacePath(projectRoot, rel);
      const name = basenameWorkspacePath(canonicalPath) || rel;
      const dotIdx = name.lastIndexOf(".");
      onOpenLocalEntry(
        {
          name,
          path: canonicalPath,
          relativePath: rel,
          isDirectory: false,
          size: 0,
          ext: dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "",
        },
        effectiveLocation
      );
    } else if (projectRoot) {
      void getVeloomClient()
        .files.revealInFinder(p, projectRoot)
        .catch(() => {
          onStatusMessage(t("sf.stage.externalPath", { path: p }));
        });
    }
  }

  function buildRefineDraftPrompt(aiDraft: CanvasDraftRecord, instruction: string) {
    return t("sf.stage.refineDraftPrompt", {
      path: openFile.relativePath,
      original: aiDraft.originalText.slice(0, 320),
      replacement: aiDraft.replacement.slice(0, 420),
      instruction,
    });
  }

  const fileMenu: FileMenuItem[] = [
    ...(onMoveToDetachedWindow
      ? [
          {
            label: t("sf.stage.moveToDetachedWindow"),
            icon: <AppWindow size={14} />,
            run: () =>
              onMoveToDetachedWindow({
                isManualDirtyEditor,
                isDirty: editorDirtyRef.current || manualDirtyRef.current,
                initialMode: csvSourceActive ? "edit" : initialEditorMode,
                targetLine: effectiveLine,
                location,
              }),
          },
        ]
      : []),
    ...(onOpenFullChat
      ? [
          {
            label: t("sf.stage.openInFullChat"),
            icon: <MessageSquare size={14} />,
            run: () => askAboutFile(onOpenFullChat),
          },
        ]
      : []),
    {
      label: t("sf.common.showInFinder"),
      icon: <ExternalLink size={14} />,
      run: () => void getVeloomClient().files.revealInFinder(openFile.path, project.path),
    },
    { label: t("sf.common.backToFiles"), icon: <ArrowLeft size={14} />, run: onReturnToDirectory },
  ];

  const fileActions = fileMenu.map(
    (item) =>
      item && (
        <button key={item.label} type="button" className="vl-menu-item" role="menuitem" onClick={item.run}>
          {item.icon}
          <span>{item.label}</span>
        </button>
      )
  );

  return (
    <div ref={stageRootRef} className="space-page space-editor-page">
      {!hasDocumentToolbar && (
        <SpaceExtraFormatToolbar
          active={active}
          openFile={openFile}
          kind={kind}
          spreadsheetData={spreadsheetData}
          extraToolbarItems={
            kind === "media" && isTranscribableMediaExt(openFile.ext)
              ? buildMediaTranscribeToolbarItems({ runner: transcribeRunner, filePath: openFile.path, t })
              : isWorkspaceImage
                ? [
                    {
                      id: "annotate-redact-image",
                      label: t("cm.annotate.toolRedact"),
                      icon: <EyeOff size={14} />,
                      display: "pill",
                      priority: 8,
                      onSelect: () => setAnnotateImageOpen(true),
                    },
                  ]
                : undefined
          }
          fileActions={fileActions}
          onReturnToDirectory={onReturnToDirectory}
          onAskHere={() => askAboutFile(onAskAiInChat)}
        />
      )}

      {(externalConflict || localDraftConflict) && (
        <div className="disk-conflict-banner">
          <span>{t("sf.stage.externalConflict")}</span>
          <div className="disk-conflict-actions">
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              disabled={diskReloadPending}
              onClick={() => void reloadDiskVersion()}
            >
              {t("sf.stage.loadDiskLatest")}
            </button>
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={() => {
                setLocalDraftConflict(false);
                onDismissConflict();
              }}
            >
              {t("sf.stage.keepCurrentEdits")}
            </button>
          </div>
        </div>
      )}

      {(kind === "office" || kind === "spreadsheet") && (
        <OfficeDraftBanner
          projectRoot={project.path}
          drafts={fileDrafts}
          onApplyDraft={handleApplyOfficeDraft}
          onRejectDraft={handleRejectAiDraft}
        />
      )}

      {kind === "spreadsheet" && isCsvOrTsv && !csvSourceActive && (
        <SpaceCsvDraftBanner
          projectRoot={project.path}
          drafts={fileDrafts}
          onSwitchToSource={() => void enterCsvSourceEdit()}
          onAcceptDraft={handleAcceptCsvDraftInTable}
          onRejectDraft={handleRejectAiDraft}
        />
      )}

      <div
        inert={diskReloadPending}
        className={`space-canvas-host${hasDocumentToolbar ? " is-doc-editor" : ""}`}
      >
        {kind === "mindmap" ? (
          <MindMapCanvas
            searchLocation={location?.kind === "mindmap" ? location : undefined}
            key={openFile.path}
            initialMode={initialEditorMode === "preview" ? "read" : "edit"}
            autoSaveScope="space"
            fileActions={fileActions}
            onBack={onReturnToDirectory}
            onAskHere={() => askAboutFile(onAskAiInChat)}
            onCreateFromMap={(nodeIds) => sendOpenFileToAi(nodeIds)}
            onSendSelectionToAi={(_prompt, nodeIds) => sendOpenFileToAi(nodeIds)}
            onReload={() => onReloadFromDisk(true)}
            filePath={openFile.path}
            relativePath={openFile.relativePath}
            fileName={openFile.name}
            projectRoot={project.path}
            rawContent={fileContent}
            aiDrafts={fileDrafts}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
            onResolveAiDraft={async (draftId, accept, mergedJson) => {
              if (accept && mergedJson) {
                await applyAiDraftContent(draftId, mergedJson, t("sf.stage.mindmapDraftAccepted"));
                return;
              }
              await handleRejectAiDraft(draftId);
            }}
            onSave={saveText}
            onDirtyChange={reportDirty}
            onAnchorChange={recordMindMapAnchor}
            onAskAiForBranch={(prompt) => {
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: openFile.path,
                  label: t("sf.stage.mindmapRewriteLabel", { name: openFile.name }),
                  prompt,
                });
              } else {
                onAskAiInChat(prompt, openFile.path);
              }
            }}
            onOpenLocalFile={handleOpenLocalFilePath}
            onOpenWebUrl={handleOpenWebUrl}
          />
        ) : isChart ? (
          <ChartPreviewCanvas
            fileName={openFile.name}
            filePath={openFile.path}
            relativePath={openFile.relativePath}
            rawContent={fileContent}
            fileActions={fileActions}
            onBack={onReturnToDirectory}
            onAnchorChange={(summary) => onRecordAnchor({ selectedText: summary || undefined })}
            onAskAiForSelection={(prompt) => onAskAiInChat(prompt, openFile.path)}
          />
        ) : kind === "office" && officeData ? (
          <OfficeDocPreview
            relativePath={openFile.relativePath}
            fileName={openFile.name}
            filePath={openFile.path}
            projectRoot={project.path}
            onReloadFromDisk={async () => {
              onMarkSelfSave?.(true);
              manualDirtyRef.current = false;
              onDirtyChange(false);
              await onReloadFromDisk(true);
              await onRefreshFiles();
            }}
            data={officeData}
            location={displayLocation}
            onBack={onReturnToDirectory}
            fileActions={fileActions}
            onAnchorChange={onHandleOfficeAnchor}
            onAskAi={(prompt) => onAskAiInChat(prompt, openFile.path)}
            onAskAiScoped={(scope) => sendOpenFileToAi(undefined, scope)}
            onAskHere={() => askAboutFile(onAskAiInChat)}
            onDirtyChange={reportDirty}
          />
        ) : kind === "spreadsheet" && csvSourceActive ? (
          <CodeFileEditor
            key={`${openFile.path}:csv-src`}
            value={fileContent}
            fileName={openFile.name}
            relativePath={openFile.relativePath}
            filePath={openFile.path}
            projectRoot={projectRoot}
            ext={openFile.ext}
            initialMode="edit"
            autoSaveScope="space"
            fileActions={fileActions}
            backLabel={t("sf.stage.backToTableView")}
            onBack={() => {
              void (async () => {
                if (!(await flushAllAutoSaves("space"))) return;
                const ok = await onReloadFromDisk(true);
                if (ok) setCsvSourceMode(false);
              })();
            }}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
            aiDrafts={fileDrafts}
            onAcceptAiDraft={(aiDraft, nextContent) => handleAcceptAiDraft(aiDraft, nextContent)}
            onRejectAiDraft={handleRejectAiDraft}
            onRefineAiDraft={handleRefineAiDraft}
            onSave={saveText}
            onDirtyChange={reportDirty}
            onSelectionChange={(anchor) => onRecordAnchor({ selectedText: anchor?.text || undefined })}
            onAskAiForSelection={handleSelectionRewrite}
          />
        ) : kind === "spreadsheet" && spreadsheetData ? (
          <SpreadsheetPreview
            key={openFile.path}
            relativePath={openFile.relativePath}
            fileName={openFile.name}
            data={spreadsheetData}
            target={displayLocation?.kind === "spreadsheet" ? displayLocation : undefined}
            filePath={openFile.path}
            projectRoot={project.path}
            onReloadFromDisk={async () => {
              onMarkSelfSave?.(true);
              manualDirtyRef.current = false;
              onDirtyChange(false);
              await onReloadFromDisk(true);
              await onRefreshFiles();
            }}
            askLabel={t("sf.common.askHere")}
            onBack={onReturnToDirectory}
            fileActions={fileActions}
            extraToolbarItems={
              isCsvOrTsv
                ? [
                    {
                      id: "csv-source-edit",
                      label: t("sf.stage.sourceEdit"),
                      icon: <FileText size={14} />,
                      display: "pill",
                      priority: 8,
                      onSelect: () => {
                        void enterCsvSourceEdit();
                      },
                    },
                  ]
                : undefined
            }
            onAskHere={() => askAboutFile(onAskAiInChat)}
            onRangeSelected={(anchor) =>
              onRecordAnchor({ sheetRange: anchor?.range, selectedText: anchor?.previewText })
            }
            onAskAiForRange={(prompt) => onAskAiInChat(prompt, openFile.path)}
            onAskAiScoped={(scope) => sendOpenFileToAi(undefined, scope)}
            onDirtyChange={reportDirty}
          />
        ) : isMarkdownFile ? (
          <MarkdownEditor
            initialLine={effectiveLine}
            lineSeq={effectiveLineSeq}
            lineLocation={location?.kind === "line" ? location : undefined}
            audioLocation={location?.kind === "audio" ? location : undefined}
            audioSeq={effectiveLineSeq}
            key={openFile.path}
            fileActions={fileActions}
            onBack={onReturnToDirectory}
            onAskHere={(selectedText: string) => askAboutFile(onAskAiInChat, selectedText)}
            value={fileContent}
            documentTitle={openFile.name}
            documentFilePath={openFile.path}
            projectRoot={project.path}
            projectId={project.id}
            isMarkdown
            initialMode={initialEditorMode}
            autoSaveScope="space"
            aiDrafts={fileDrafts}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
            onAcceptAiDraft={(aiDraft, nextContent) =>
              handleAcceptAiDraft(aiDraft, nextContent, t("sf.stage.docDraftAccepted"))
            }
            onRejectAiDraft={handleRejectAiDraft}
            onRefineAiDraft={handleRefineAiDraft}
            onSave={saveText}
            onDirtyChange={reportDirty}
            onSelectionChange={(selected) => onRecordAnchor({ selectedText: selected || undefined })}
            onAskAiForSelection={(selected, instruction) => {
              const request = instruction
                ? t("sf.stage.mdSelectionReqWithInstr", { instruction })
                : t("sf.stage.mdSelectionReqDefault");
              const prompt = t("sf.stage.mdSelectionPrompt", {
                path: openFile.relativePath,
                excerpt: selected.slice(0, 400),
                request,
              });
              handleSelectionRewrite(prompt);
            }}
            onOpenLocalFile={handleOpenLocalFilePath}
            onOpenWebUrl={handleOpenWebUrl}
          />
        ) : editable ? (
          <CodeFileEditor
            key={openFile.path}
            value={fileContent}
            fileName={openFile.name}
            relativePath={openFile.relativePath}
            filePath={openFile.path}
            projectRoot={projectRoot}
            ext={openFile.ext}
            initialLine={effectiveLine}
            lineSeq={effectiveLineSeq}
            lineLocation={location?.kind === "line" ? location : undefined}
            initialMode={initialEditorMode === "edit" || initialEditorMode === "split" ? "edit" : "preview"}
            autoSaveScope="space"
            fileActions={fileActions}
            onBack={onReturnToDirectory}
            onAskHere={() => askAboutFile(onAskAiInChat)}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
            aiDrafts={fileDrafts}
            onAcceptAiDraft={(aiDraft, nextContent) =>
              handleAcceptAiDraft(aiDraft, nextContent, t("sf.stage.codeDraftAccepted"))
            }
            onRejectAiDraft={handleRejectAiDraft}
            onRefineAiDraft={handleRefineAiDraft}
            onSave={saveText}
            onDirtyChange={reportDirty}
            onSelectionChange={(anchor) => onRecordAnchor({ selectedText: anchor?.text || undefined })}
            onAskAiForSelection={handleSelectionRewrite}
          />
        ) : (
          <SpaceExtraFormatStage
            projectRoot={project.path}
            openFile={openFile}
            isSvg={isSvg}
            isMedia={kind === "media"}
            mediaZoom={mediaZoom}
            location={location}
            effectiveLineSeq={effectiveLineSeq}
            annotateOpen={annotateImageOpen}
            onAnnotateOpenChange={setAnnotateImageOpen}
            onChangeMediaZoom={onChangeMediaZoom}
            onRefreshFiles={onRefreshFiles}
            onStatusMessage={onStatusMessage}
            onAskAiInChat={onAskAiInChat}
          />
        )}
      </div>
    </div>
  );
}
