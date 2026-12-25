import React from "react";
import {
  ArrowLeft,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  MessageSquare,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { isChartFileName, isMarkdownExt, isTextReviewableExt } from "../../../shared/src/AttachmentTypes.js";
import { ChartPreviewCanvas } from "./charts/ChartPreviewCanvas.js";
import { buildLocalMediaUrl, isImageMediaExt, isVideoMediaExt } from "../../../shared/src/MediaPortals.js";
import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  ProjectRecord,
  SpreadsheetPreviewData,
  SearchLocation,
} from "../../../shared/src/Types.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { canReviewDraftFile } from "./EditorDrafts.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import type { FileMenuItem } from "./FileActionMenu.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import { CodeFileEditor, MarkdownEditor, MindMapCanvas, OfficeDocPreview } from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import { classifyFileEntry, fileQuestion, formatBytes, type CanvasAnchor } from "./SpaceViewHelpers.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";
import { useT } from "../app/UseLocale.js";

export type SpaceAskAiHandler = (
  promptText: string,
  filePath?: string,
  options?: { nodeIds?: string[]; promptIntent?: "create" | "edit"; sourceLabel?: string }
) => void;

interface SpaceViewEditorStageProps {
  project: ProjectRecord;
  openFile: FileEntry;
  active: boolean;
  fileContent: string;
  revision: string;
  initialEditorMode: MarkdownEditorMode;
  location?: SearchLocation;
  spreadsheetData: SpreadsheetPreviewData | null;
  officeData: OfficePreviewData | null;
  mediaZoom: number;
  externalConflict: boolean;
  statusMessage: string | null;
  fileDrafts: CanvasDraftRecord[];
  inlineAiStatus: DocumentAiStatus | null;
  getSelectedAnchor: () => CanvasAnchor | undefined;
  onReturnToDirectory: () => void;
  onReloadFromDisk: (preserveDraft?: boolean) => Promise<boolean>;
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
  spreadsheetData,
  officeData,
  mediaZoom,
  externalConflict,
  statusMessage,
  fileDrafts,
  inlineAiStatus,
  getSelectedAnchor,
  onReturnToDirectory,
  onReloadFromDisk,
  onDismissConflict,
  onChangeMediaZoom,
  onUpdateSavedContent,
  onStatusMessage,
  onDirtyChange,
  onRecordAnchor,
  onHandleOfficeAnchor,
  onOpenLocalEntry,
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
  const [diskReloadPending, setDiskReloadPending] = React.useState(false);
  const isCsvOrTsv = openFile.ext.toLowerCase() === ".csv" || openFile.ext.toLowerCase() === ".tsv";
  const [csvSourceState, setCsvSourceState] = React.useState<{
    path: string;
    text: string;
    revision: string;
  } | null>(null);
  const csvSourceActive = Boolean(isCsvOrTsv && csvSourceState?.path === openFile.path);
  const kind = classifyFileEntry(openFile);
  const isChart = isChartFileName(openFile.name);
  const isSvg = openFile.ext.toLowerCase() === ".svg";
  const editable =
    !isChart &&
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
    // A retired editor must not save its buffer against the revision the user chose to load.
    if (reloading.current) throw new DOMException(t("sf.stage.switchedToDisk"), "AbortError");
    const saved = await window.veloom.files.writeText(
      openFile.path,
      project.path,
      content,
      revisionRef.current
    );
    if (reloading.current) return;
    revisionRef.current = saved.revision;
    onUpdateSavedContent(content, saved.revision);
    if (kind !== "mindmap") await onRefreshFiles();
  }

  async function reloadDiskVersion() {
    if (reloading.current) return;
    reloading.current = true;
    setDiskReloadPending(true);
    let replaced = false;
    try {
      replaced = await onReloadFromDisk();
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

  function sendOpenFileToAi(nodeIds?: string[]) {
    const scopedNodes = nodeIds && nodeIds.length > 0 ? nodeIds : undefined;
    const sourceLabel = scopedNodes
      ? t("sf.stage.selectedBranchLabel", { name: openFile.name, count: scopedNodes.length })
      : openFile.name;
    onAskAiInChat("", openFile.path, {
      nodeIds: scopedNodes,
      sourceLabel,
    });
  }

  function handleOpenLocalFilePath(p: string, line?: number, loc?: SearchLocation) {
    const effectiveLocation: SearchLocation | undefined =
      loc ?? (line && line >= 1 ? { kind: "line", line, column: 1 } : undefined);
    if (projectRoot && p.startsWith(projectRoot)) {
      const rel = p.slice(projectRoot.length).replace(/^\/+/, "");
      const name = rel.split("/").pop() || rel;
      const dotIdx = name.lastIndexOf(".");
      onOpenLocalEntry(
        {
          name,
          path: p,
          relativePath: rel,
          isDirectory: false,
          size: 0,
          ext: dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "",
        },
        effectiveLocation
      );
    } else if (projectRoot) {
      void window.veloom.files.revealInFinder(p, projectRoot).catch(() => {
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
      run: () => void window.veloom.files.revealInFinder(openFile.path, project.path),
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
    <div className="space-page space-editor-page">
      {!hasDocumentToolbar && (
        <div className="vl-catalog-toolbar file-view-toolbar" key={String(active)}>
          <div className="vl-catalog-start">
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={t("sf.common.backToFiles")}
              aria-label={t("sf.common.backToFiles")}
              onClick={onReturnToDirectory}
            >
              <ArrowLeft size={15} />
            </button>
            <div
              className="vl-capsule-pill vl-capsule-identity editor-identity"
              title={openFile.relativePath}
            >
              {kind === "spreadsheet" ? (
                <FileSpreadsheet size={14} />
              ) : kind === "media" ? (
                isVideoMediaExt(openFile.ext) ? (
                  <Film size={14} />
                ) : (
                  <ImageIcon size={14} />
                )
              ) : (
                <FileText size={14} />
              )}
              <strong className="vl-capsule-title">{openFile.name}</strong>
              {kind === "media" && (
                <span className="vl-capsule-count">
                  {openFile.ext.replace(/^\./, "").toUpperCase()}
                  {openFile.size > 0 ? ` · ${formatBytes(openFile.size)}` : ""}
                </span>
              )}
              {kind === "spreadsheet" && spreadsheetData?.sheets[0] && (
                <span className="vl-capsule-count">
                  {spreadsheetData.sheets[0].totalRows} × {spreadsheetData.sheets[0].totalCols}
                </span>
              )}
            </div>
          </div>
          <div className="vl-catalog-actions">
            {(() => {
              const zoomPct = Math.round(mediaZoom * 100);
              const spaceViewerItems: ToolbarActionItem[] = [
                ...(kind === "media" && isImageMediaExt(openFile.ext)
                  ? [
                      {
                        id: "image-zoom",
                        label: t("sf.common.zoomPct", { pct: zoomPct }),
                        icon: <ZoomIn size={14} />,
                        priority: 20,
                        control: (
                          <div
                            className="vl-capsule-view"
                            role="group"
                            aria-label={t("sf.stage.imageZoomAria")}
                          >
                            <button
                              type="button"
                              className="vl-capsule-view-btn"
                              title={t("sf.common.zoomOut")}
                              aria-label={t("sf.common.zoomOut")}
                              onClick={() => onChangeMediaZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                            >
                              <ZoomOut size={13} />
                            </button>
                            <span className="dp-zoom-label">{zoomPct}%</span>
                            <button
                              type="button"
                              className="vl-capsule-view-btn"
                              title={t("sf.common.zoomIn")}
                              aria-label={t("sf.common.zoomIn")}
                              onClick={() => onChangeMediaZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                            >
                              <ZoomIn size={13} />
                            </button>
                          </div>
                        ),
                        submenu: [
                          {
                            id: "image-zoom-in",
                            label: t("sf.common.zoomInPct", { pct: zoomPct }),
                            icon: <ZoomIn size={14} />,
                            onSelect: () => onChangeMediaZoom((z) => Math.min(4, +(z + 0.25).toFixed(2))),
                          },
                          {
                            id: "image-zoom-out",
                            label: t("sf.common.zoomOut"),
                            icon: <ZoomOut size={14} />,
                            onSelect: () => onChangeMediaZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2))),
                          },
                          {
                            id: "image-zoom-reset",
                            label: t("sf.common.zoomReset"),
                            onSelect: () => onChangeMediaZoom(1),
                          },
                        ],
                      },
                    ]
                  : []),
                {
                  id: "ask-here",
                  label: t("sf.common.askHere"),
                  icon: <Sparkles size={14} />,
                  display: "pill",
                  priority: 10,
                  onSelect: () => askAboutFile(onAskAiInChat),
                },
              ];
              return (
                <ResponsiveToolbarActions
                  items={spaceViewerItems}
                  menuLabel={t("sf.stage.moreFileActions")}
                  extraMenuChildren={fileActions}
                />
              );
            })()}
          </div>
        </div>
      )}

      {externalConflict && (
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
            <button type="button" className="btn-ghost mm-tool-btn" onClick={onDismissConflict}>
              {t("sf.stage.keepCurrentEdits")}
            </button>
          </div>
        </div>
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
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: accept ? "applied" : "rejected",
                projectRoot: project.path,
                nextContent: accept ? mergedJson : undefined,
                expectedRevision: revisionRef.current || revision,
              });
              if (!res.ok) throw new Error(res.error);
              if (accept && mergedJson && res.revision) {
                revisionRef.current = res.revision;
                onUpdateSavedContent(mergedJson, res.revision, t("sf.stage.mindmapDraftAccepted"));
              }
              await onRefreshDrafts?.();
            }}
            onSave={saveText}
            onDirtyChange={onDirtyChange}
            onAnchorChange={(anchor) =>
              onRecordAnchor({
                mindmapNodeId: anchor?.nodeId,
                mindmapNodePath: anchor?.nodePath,
                selectedText: anchor?.summary,
              })
            }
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
              await onReloadFromDisk(true);
              await onRefreshFiles();
            }}
            data={officeData}
            location={location}
            onBack={onReturnToDirectory}
            fileActions={fileActions}
            onAnchorChange={onHandleOfficeAnchor}
            onAskAi={(prompt) => onAskAiInChat(prompt, openFile.path)}
            onAskHere={() => askAboutFile(onAskAiInChat)}
          />
        ) : kind === "spreadsheet" && csvSourceActive && csvSourceState ? (
          <CodeFileEditor
            key={`${openFile.path}:csv-src`}
            value={csvSourceState.text}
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
              void flushAllAutoSaves("space").then((flushed) => {
                if (!flushed) return;
                setCsvSourceState(null);
                void onReloadFromDisk();
              });
            }}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
            aiDrafts={fileDrafts}
            onAcceptAiDraft={async (aiDraft, nextContent) => {
              const res = await window.veloom.files.resolveDraft({
                draftId: aiDraft.draftId,
                status: "applied",
                projectRoot: project.path,
                nextContent,
                expectedRevision: csvSourceState.revision,
              });
              if (!res.ok) throw new Error(res.error);
              const nextRev = res.revision ?? csvSourceState.revision;
              revisionRef.current = nextRev;
              setCsvSourceState({ path: openFile.path, text: nextContent, revision: nextRev });
              await onRefreshDrafts?.();
              await onRefreshFiles();
            }}
            onRejectAiDraft={async (draftId) => {
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: "rejected",
                projectRoot: project.path,
              });
              if (!res.ok) throw new Error(res.error);
              await onRefreshDrafts?.();
            }}
            onRefineAiDraft={(aiDraft, instruction) => {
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
            }}
            onSave={async (nextText) => {
              const saved = await window.veloom.files.writeText(
                openFile.path,
                project.path,
                nextText,
                csvSourceState.revision
              );
              revisionRef.current = saved.revision;
              setCsvSourceState({ path: openFile.path, text: nextText, revision: saved.revision });
              await onRefreshFiles();
            }}
            onDirtyChange={onDirtyChange}
            onSelectionChange={(anchor) => onRecordAnchor({ selectedText: anchor?.text || undefined })}
            onAskAiForSelection={(prompt) => {
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: openFile.path,
                  label: t("sf.stage.selectionRewriteLabel", { name: openFile.name }),
                  prompt,
                });
              } else {
                onAskAiInChat(prompt, openFile.path);
              }
            }}
          />
        ) : kind === "spreadsheet" && spreadsheetData ? (
          <SpreadsheetPreview
            key={openFile.path}
            relativePath={openFile.relativePath}
            fileName={openFile.name}
            data={spreadsheetData}
            target={location?.kind === "spreadsheet" ? location : undefined}
            filePath={openFile.path}
            projectRoot={project.path}
            onReloadFromDisk={async () => {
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
                        void window.veloom.files
                          .readText(openFile.path, project.path)
                          .then((snap) => {
                            setCsvSourceState({
                              path: openFile.path,
                              text: snap.content,
                              revision: snap.revision,
                            });
                          })
                          .catch((err) => {
                            onStatusMessage(err instanceof Error ? err.message : String(err));
                          });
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
          />
        ) : kind === "media" && !isSvg ? (
          <div className="dp-image-view">
            {isVideoMediaExt(openFile.ext) ? (
              <div className="dp-video-stage">
                <video
                  key={openFile.path}
                  className="dp-video-player"
                  src={buildLocalMediaUrl(project.path, openFile.path)}
                  controls
                  playsInline
                  preload="metadata"
                />
              </div>
            ) : (
              <ImageZoomStage
                src={buildLocalMediaUrl(project.path, openFile.path)}
                alt={openFile.name}
                zoom={mediaZoom}
                onZoomChange={onChangeMediaZoom}
              />
            )}
            <footer className="vl-viewer-statusbar">
              <span className="vl-viewer-statusbar-left">
                {openFile.ext.replace(/^\./, "").toUpperCase()}
                {openFile.size > 0 ? ` · ${formatBytes(openFile.size)}` : ""}
              </span>
              <span className="vl-viewer-statusbar-right">
                {isImageMediaExt(openFile.ext)
                  ? t("sf.stage.mediaReadOnly", { pct: Math.round(mediaZoom * 100) })
                  : t("sf.common.readOnlyPreview")}
              </span>
            </footer>
          </div>
        ) : isMarkdownFile ? (
          <MarkdownEditor
            lineLocation={location?.kind === "line" ? location : undefined}
            key={openFile.path}
            fileActions={fileActions}
            onBack={onReturnToDirectory}
            onAskHere={(selectedText: string) => askAboutFile(onAskAiInChat, selectedText)}
            value={fileContent}
            documentTitle={openFile.name}
            documentFilePath={openFile.path}
            projectRoot={project.path}
            isMarkdown
            initialMode={initialEditorMode}
            autoSaveScope="space"
            aiDrafts={fileDrafts}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
            onAcceptAiDraft={async (aiDraft, nextContent) => {
              const res = await window.veloom.files.resolveDraft({
                draftId: aiDraft.draftId,
                status: "applied",
                projectRoot: project.path,
                nextContent,
                expectedRevision: revisionRef.current || revision,
              });
              if (!res.ok) throw new Error(res.error);
              if (res.revision) revisionRef.current = res.revision;
              onUpdateSavedContent(nextContent, res.revision, t("sf.stage.docDraftAccepted"));
              await onRefreshDrafts?.();
            }}
            onRejectAiDraft={async (draftId) => {
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: "rejected",
                projectRoot: project.path,
              });
              if (!res.ok) throw new Error(res.error);
              await onRefreshDrafts?.();
            }}
            onRefineAiDraft={(aiDraft, instruction) => {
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
            }}
            onSave={saveText}
            onDirtyChange={onDirtyChange}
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
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: openFile.path,
                  label: t("sf.stage.selectionRewriteLabel", { name: openFile.name }),
                  prompt,
                });
              } else {
                onAskAiInChat(prompt, openFile.path);
              }
            }}
            onOpenLocalFile={handleOpenLocalFilePath}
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
            initialLine={location?.kind === "line" ? location.line : undefined}
            lineLocation={location?.kind === "line" ? location : undefined}
            initialMode={initialEditorMode === "edit" || initialEditorMode === "split" ? "edit" : "preview"}
            autoSaveScope="space"
            fileActions={fileActions}
            onBack={onReturnToDirectory}
            onAskHere={() => askAboutFile(onAskAiInChat)}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(openFile.path) : undefined}
            aiDrafts={fileDrafts}
            onAcceptAiDraft={async (aiDraft, nextContent) => {
              const res = await window.veloom.files.resolveDraft({
                draftId: aiDraft.draftId,
                status: "applied",
                projectRoot: project.path,
                nextContent,
                expectedRevision: revisionRef.current || revision,
              });
              if (!res.ok) throw new Error(res.error);
              if (res.revision) revisionRef.current = res.revision;
              onUpdateSavedContent(nextContent, res.revision, t("sf.stage.codeDraftAccepted"));
              await onRefreshDrafts?.();
            }}
            onRejectAiDraft={async (draftId) => {
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: "rejected",
                projectRoot: project.path,
              });
              if (!res.ok) throw new Error(res.error);
              await onRefreshDrafts?.();
            }}
            onRefineAiDraft={(aiDraft, instruction) => {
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
            }}
            onSave={saveText}
            onDirtyChange={onDirtyChange}
            onSelectionChange={(anchor) => onRecordAnchor({ selectedText: anchor?.text || undefined })}
            onAskAiForSelection={(prompt) => {
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: openFile.path,
                  label: t("sf.stage.selectionRewriteLabel", { name: openFile.name }),
                  prompt,
                });
              } else {
                onAskAiInChat(prompt, openFile.path);
              }
            }}
          />
        ) : (
          <div className="dp-image-view">
            <div className="space-binary-placeholder">
              <FileText size={28} color="var(--vl-muted)" />
              <div>
                <strong>{openFile.name}</strong>
                <p>{t("sf.stage.binaryUnsupported", { ext: openFile.ext || t("sf.stage.binaryKind") })}</p>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => void window.veloom.files.revealInFinder(openFile.path, project.path)}
                >
                  <ExternalLink size={13} />
                  {t("sf.common.showInFinder")}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() =>
                    onAskAiInChat(
                      t("sf.stage.binaryAskPrompt", { path: openFile.relativePath }),
                      openFile.path
                    )
                  }
                >
                  <Sparkles size={13} />
                  {t("sf.common.askHere")}
                </button>
              </div>
            </div>
            <footer className="vl-viewer-statusbar">
              <span className="vl-viewer-statusbar-left">
                <FileText size={12} />
                <span>
                  {openFile.ext ? openFile.ext.replace(/^\./, "").toUpperCase() : t("sf.stage.binaryFile")}
                  {openFile.size > 0 ? ` · ${formatBytes(openFile.size)}` : ""}
                </span>
              </span>
              <span className="vl-viewer-statusbar-right">{t("sf.stage.externalOpen")}</span>
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}
