import { useCallback, useEffect, useRef, useState } from "react";
import {
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  FolderTree,
  Image as ImageIcon,
  Layers,
  Maximize2,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  isMarkdownExt,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
} from "../../../shared/src/AttachmentTypes.js";
import { buildLocalMediaUrl, isImageMediaExt, isVideoMediaExt } from "../../../shared/src/MediaPortals.js";
import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  SpreadsheetPreviewData,
  SearchLocation,
} from "../../../shared/src/Types.js";
import { CodeFileEditor, MarkdownEditor, MindMapCanvas, OfficeDocPreview } from "./LazyDocumentEditors.js";
import { useFloatingToast } from "./FloatingToast.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { canReviewDraftFile, clearEditorDraft } from "./EditorDrafts.js";
import { confirmAction } from "./ConfirmDialog.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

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
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  onOpenFileTree?: () => void;
  onOpenCatalog?: () => void;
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

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
  onOpenCatalog,
  onOpenInSpace,
  onAskAiForSelection,
  inlineAiStatus = null,
  onInlineAiRewrite,
  onOpenInlineAiReply,
  fileDrafts = [],
  onRefreshDrafts,
}: DocumentPreviewTabProps) {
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
  const [externalConflict, setExternalConflict] = useState(false);
  const mapSelection = useRef("");
  const revisionRef = useRef("");
  const lastSelfSaveAtRef = useRef(0);
  const lastHandledSignalSeqRef = useRef(0);
  const reloadingRef = useRef(false);
  const diskGeneration = useRef(0);
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [diskReloadPending, setDiskReloadPending] = useState(false);
  const isCsvOrTsv = entry.ext.toLowerCase() === ".csv" || entry.ext.toLowerCase() === ".tsv";
  const [csvSourceMode, setCsvSourceMode] = useState(false);
  const retiredOrReloading = () => reloadingRef.current || editorGeneration !== diskGeneration.current;
  const toast = useFloatingToast();

  const isMap = isMindMapFileName(entry.name);
  const isSheet = isSpreadsheetExt(entry.ext);
  const isOffice = isOfficeDocExt(entry.ext);
  const isSvg = entry.ext.toLowerCase() === ".svg";
  const isImage = !isSvg && isImageMediaExt(entry.ext);
  const isVideo = isVideoMediaExt(entry.ext);
  const isTextEditable =
    !isMap && !isSheet && !isOffice && !isImage && !isVideo && canReviewDraftFile(entry.ext);
  const isMarkdownDoc = isTextEditable && isMarkdownExt(entry.ext);

  const dirtyChangeRef = useRef(onDirtyChange);
  dirtyChangeRef.current = onDirtyChange;
  const handleDirtyChange = useCallback((nextDirty: boolean) => {
    setDirty(nextDirty);
    dirtyChangeRef.current?.(nextDirty);
  }, []);

  const loadSequence = useRef(0);
  const loadContent = useCallback(
    async (discardLocalDraft = false) => {
      const sequence = ++loadSequence.current;
      const replaceEditor = discardLocalDraft && (isMap || isTextEditable);
      if (replaceEditor) {
        reloadingRef.current = true;
        setDiskReloadPending(true);
      } else {
        setLoading(true);
        setExternalConflict(false);
      }
      setErrorText(null);
      try {
        if (isMap || isTextEditable) {
          const res = await window.veloom.files.readText(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return;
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
          if (sequence !== loadSequence.current) return;
          setSpreadsheetData(data);
          setOfficeData(null);
          setImageData(null);
        } else if (isOffice) {
          const data = await window.veloom.files.readOfficePreview(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return;
          setOfficeData(data);
          setSpreadsheetData(null);
          setImageData(null);
        } else if (isImage) {
          const data = await window.veloom.files.readImageDataUrl(entry.path, projectRoot);
          if (sequence !== loadSequence.current) return;
          setImageData(data);
          setSpreadsheetData(null);
          setOfficeData(null);
        } else if (isVideo) {
          setSpreadsheetData(null);
          setOfficeData(null);
          setImageData(null);
        } else {
          setContent(
            `暂不支持直接预览该二进制格式（${entry.ext || "未知"}）。\n你可以点击右上角在访达中打开，或在对话中让 AI 读取处理：${entry.relativePath}`
          );
        }
      } catch (err) {
        if (sequence !== loadSequence.current) return;
        const message = err instanceof Error ? err.message : String(err);
        if (replaceEditor) toast.error(`读取失败：${message}`);
        else setErrorText(message);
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
      isMap,
      isOffice,
      isSheet,
      isTextEditable,
      isVideo,
      handleDirtyChange,
      projectRoot,
      toast,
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
    void window.veloom.files.watchFile(entry.path, projectRoot).catch(() => {});
    return () => {
      void window.veloom.files.unwatchFile(entry.path, projectRoot);
      void window.veloom.files.setActiveCanvas(projectRoot, null).catch(() => {});
    };
  }, [active, entry.path, projectRoot]);

  useEffect(() => {
    if (!active || loading || errorText) return;
    const canvasKind = isMap
      ? "mindmap"
      : isSheet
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
        revision: isMap || isTextEditable ? revision : undefined,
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
    isOffice,
    isSheet,
    isTextEditable,
    officeData?.kind,
    projectRoot,
    revision,
  ]);

  // Handle external disk updates
  useEffect(() => {
    if (!fileChangedSignal || fileChangedSignal.filePath !== entry.path) return;
    if (lastHandledSignalSeqRef.current === fileChangedSignal.seq) return;
    lastHandledSignalSeqRef.current = fileChangedSignal.seq;
    // Ignore file-watcher echo triggered by our own auto-save
    if (Date.now() - lastSelfSaveAtRef.current < 1600) return;
    if (dirty) {
      setExternalConflict(true);
      return;
    }
    void loadContent().then(() => {
      toast.info("已同步外部文件更新");
    });
  }, [fileChangedSignal, entry.path, dirty, loadContent, toast]);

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
    (anchor: { nodeId: string; nodePath: string[]; summary: string } | null) => {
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
    <>
      {onOpenInSpace && (
        <button type="button" onClick={() => onOpenInSpace(entry.path)}>
          <Maximize2 size={14} />
          在空间打开
        </button>
      )}
      {onOpenCatalog && (
        <button type="button" onClick={onOpenCatalog}>
          <Layers size={14} />
          项目内容索引
        </button>
      )}
      {onOpenFileTree && (
        <button type="button" onClick={onOpenFileTree}>
          <FolderTree size={14} />
          在文件树中定位
        </button>
      )}
      <button type="button" onClick={() => void window.veloom.files.revealInFinder(entry.path, projectRoot)}>
        <FolderOpen size={14} />
        在访达中显示
      </button>
      <button
        type="button"
        onClick={() => {
          void (async () => {
            if (dirty) {
              const ok = await confirmAction({
                title: "放弃未保存修改？",
                description: "从磁盘重新读取将覆盖当前未保存内容，确定继续吗？",
                confirmLabel: "放弃并重新读取",
                tone: "danger",
              });
              if (!ok) return;
            }
            await loadContent(true);
          })();
        }}
      >
        <RefreshCw size={14} />
        从磁盘重新读取
      </button>
    </>
  );
  const mediaMeta =
    isImage && imageData
      ? `${imageData.mimeType.replace(/^image\//, "").toUpperCase()} · ${formatSize(imageData.size)}`
      : isVideo
        ? `${entry.ext.replace(/^\./, "").toUpperCase() || "VIDEO"}${entry.size > 0 ? ` · ${formatSize(entry.size)}` : ""}`
        : isSheet && spreadsheetData?.sheets[0]
          ? `${spreadsheetData.sheets[0].totalRows} × ${spreadsheetData.sheets[0].totalCols}`
          : null;

  const hasOwnHeader =
    (isMap || isTextEditable || (isOffice && Boolean(officeData)) || (isSheet && Boolean(spreadsheetData))) &&
    !loading &&
    !errorText;

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      {!hasOwnHeader && (
        <header className="rp-subtoolbar" role="toolbar" aria-label="文件预览操作">
          <div className="editor-header-start">
            <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={entry.path}>
              {isSheet ? (
                <FileSpreadsheet size={14} />
              ) : isVideo ? (
                <Film size={14} />
              ) : isImage ? (
                <ImageIcon size={14} />
              ) : (
                <FileText size={14} />
              )}
              <strong>{entry.name}</strong>
              {mediaMeta && <span className="vl-capsule-count">{mediaMeta}</span>}
            </span>
          </div>
          <div className="rp-subtoolbar-actions">
            {(() => {
              const previewToolbarItems: ToolbarActionItem[] =
                isImage && imageData && !loading && !errorText
                  ? [
                      {
                        id: "img-zoom",
                        label: `缩放 (${Math.round(imageZoom * 100)}%)`,
                        icon: <ZoomIn size={14} />,
                        priority: 10,
                        control: (
                          <div className="vl-capsule-view" role="group" aria-label="图片缩放">
                            <button
                              type="button"
                              className="vl-capsule-view-btn"
                              title="缩小"
                              aria-label="缩小"
                              onClick={() => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                            >
                              <ZoomOut size={13} />
                            </button>
                            <span className="dp-zoom-label">{Math.round(imageZoom * 100)}%</span>
                            <button
                              type="button"
                              className="vl-capsule-view-btn"
                              title="放大"
                              aria-label="放大"
                              onClick={() => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                            >
                              <ZoomIn size={13} />
                            </button>
                          </div>
                        ),
                        submenu: [
                          {
                            id: "img-zoom-in",
                            label: `放大 (${Math.round(imageZoom * 100)}%)`,
                            icon: <ZoomIn size={14} />,
                            onSelect: () => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2))),
                          },
                          {
                            id: "img-zoom-out",
                            label: "缩小",
                            icon: <ZoomOut size={14} />,
                            onSelect: () => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2))),
                          },
                          {
                            id: "img-zoom-reset",
                            label: "重置为 100%",
                            onSelect: () => setImageZoom(1),
                          },
                        ],
                      },
                    ]
                  : [];

              return (
                <ResponsiveToolbarActions
                  items={previewToolbarItems}
                  menuLabel="更多文件操作"
                  extraMenuChildren={fileActions}
                />
              );
            })()}
          </div>
        </header>
      )}

      {externalConflict && (
        <div className="disk-conflict-banner">
          <span>该文件已在磁盘上被外部更新，当前有未保存改动：</span>
          <div className="disk-conflict-actions">
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              disabled={diskReloadPending}
              onClick={() => void loadContent(true)}
            >
              加载磁盘最新
            </button>
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={() => setExternalConflict(false)}
            >
              保留当前编辑
            </button>
          </div>
        </div>
      )}

      <div className="dp-body" key={editorGeneration} inert={diskReloadPending}>
        {loading ? (
          <div className="dp-placeholder">正在读取文件…</div>
        ) : errorText ? (
          <div className="dp-placeholder">读取失败：{errorText}</div>
        ) : isMap ? (
          <MindMapCanvas
            searchLocation={location?.kind === "mindmap" ? location : undefined}
            filePath={entry.path}
            relativePath={entry.relativePath}
            fileName={entry.name}
            projectRoot={projectRoot}
            rawContent={content}
            fileActions={fileActions}
            initialMode={initialMode === "preview" ? "read" : "edit"}
            autoSaveScope="workbench"
            compact
            aiDrafts={fileDrafts}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
            onResolveAiDraft={async (draftId, accept, mergedJson) => {
              lastSelfSaveAtRef.current = Date.now();
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: accept ? "applied" : "rejected",
                projectRoot,
                nextContent: accept ? mergedJson : undefined,
                expectedRevision: revisionRef.current || revision,
              });
              if (!res.ok) throw new Error(res.error);
              if (accept && mergedJson && res.revision) {
                lastSelfSaveAtRef.current = Date.now();
                revisionRef.current = res.revision;
                setContent(mergedJson);
                setRevision(res.revision);
                setExternalConflict(false);
              }
              await onRefreshDrafts?.();
            }}
            onSave={async (nextJson) => {
              if (retiredOrReloading()) throw new DOMException("已切换到磁盘版本", "AbortError");
              lastSelfSaveAtRef.current = Date.now();
              const saved = await window.veloom.files.writeText(
                entry.path,
                projectRoot,
                nextJson,
                revisionRef.current || revision
              );
              if (retiredOrReloading()) return;
              lastSelfSaveAtRef.current = Date.now();
              revisionRef.current = saved.revision;
              setRevision(saved.revision);
              setContent(nextJson);
              setExternalConflict(false);
            }}
            onDirtyChange={handleDirtyChange}
            onAnchorChange={handleMindMapAnchor}
            onAskAiForBranch={(prompt) => {
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: entry.path,
                  label: `${entry.name} · 思维导图改写`,
                  prompt,
                });
              } else {
                onAskAiForSelection(prompt);
              }
            }}
            onOpenLocalFile={onOpenLocalFile}
            onOpenWebUrl={onOpenWebUrl}
          />
        ) : isSheet && csvSourceMode ? (
          <CodeFileEditor
            key={`${entry.path}:csv-src`}
            value={content}
            fileName={entry.name}
            relativePath={entry.relativePath}
            filePath={entry.path}
            ext={entry.ext}
            compact
            initialMode="edit"
            autoSaveScope="workbench"
            fileActions={fileActions}
            backLabel="返回表格视图"
            onBack={() => {
              setCsvSourceMode(false);
              void loadContent();
            }}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
            aiDrafts={fileDrafts}
            onSave={async (nextContent) => {
              if (retiredOrReloading()) throw new DOMException("已切换到磁盘版本", "AbortError");
              lastSelfSaveAtRef.current = Date.now();
              const saved = await window.veloom.files.writeText(
                entry.path,
                projectRoot,
                nextContent,
                revisionRef.current || revision
              );
              lastSelfSaveAtRef.current = Date.now();
              revisionRef.current = saved.revision;
              setRevision(saved.revision);
              setContent(nextContent);
              setExternalConflict(false);
            }}
            onDirtyChange={handleDirtyChange}
            onSelectionChange={(anchor) => handleTextSelection(anchor?.text ?? "")}
            onAskAiForSelection={(prompt) => {
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: entry.path,
                  label: `${entry.name} · 选区改写`,
                  prompt,
                });
              } else {
                onAskAiForSelection(prompt);
              }
            }}
          />
        ) : isSheet && spreadsheetData ? (
          <SpreadsheetPreview
            relativePath={entry.relativePath}
            fileName={entry.name}
            data={spreadsheetData}
            target={location?.kind === "spreadsheet" ? location : undefined}
            filePath={entry.path}
            projectRoot={projectRoot}
            compact
            fileActions={fileActions}
            extraToolbarItems={
              isCsvOrTsv
                ? [
                    {
                      id: "csv-source-edit",
                      label: "源码编辑",
                      icon: <FileText size={14} />,
                      display: "pill",
                      priority: 8,
                      onSelect: () => {
                        void window.veloom.files
                          .readText(entry.path, projectRoot)
                          .then((snap) => {
                            setContent(snap.content);
                            revisionRef.current = snap.revision;
                            setRevision(snap.revision);
                            setCsvSourceMode(true);
                          })
                          .catch((err) => {
                            toast.error(err instanceof Error ? err.message : String(err));
                          });
                      },
                    },
                  ]
                : undefined
            }
            onRangeSelected={handleSheetRange}
            onAskAiForRange={onAskAiForSelection}
          />
        ) : isOffice && officeData ? (
          <OfficeDocPreview
            relativePath={entry.relativePath}
            fileName={entry.name}
            filePath={entry.path}
            data={officeData}
            location={location}
            compact
            fileActions={fileActions}
            onAnchorChange={handleOfficeAnchor}
            onAskAi={onAskAiForSelection}
          />
        ) : isImage && imageData ? (
          <div className="dp-image-view">
            <div className="dp-image-stage">
              <img src={imageData.dataUrl} alt={entry.name} style={{ zoom: imageZoom }} />
            </div>
            <footer className="vl-viewer-statusbar">
              <span className="vl-viewer-statusbar-left">{mediaMeta || "图片"}</span>
              <span className="vl-viewer-statusbar-right">{Math.round(imageZoom * 100)}% · 只读预览</span>
            </footer>
          </div>
        ) : isVideo ? (
          <div className="dp-image-view">
            <div className="dp-video-stage">
              <video
                key={entry.path}
                className="dp-video-player"
                src={buildLocalMediaUrl(projectRoot, entry.path)}
                controls
                playsInline
                preload="metadata"
              />
            </div>
            <footer className="vl-viewer-statusbar">
              <span className="vl-viewer-statusbar-left">{mediaMeta || "视频"}</span>
              <span className="vl-viewer-statusbar-right">只读预览</span>
            </footer>
          </div>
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
            autoSaveScope="workbench"
            fileActions={fileActions}
            aiDrafts={fileDrafts}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
            onAcceptAiDraft={async (aiDraft, nextContent) => {
              lastSelfSaveAtRef.current = Date.now();
              const res = await window.veloom.files.resolveDraft({
                draftId: aiDraft.draftId,
                status: "applied",
                projectRoot,
                nextContent,
                expectedRevision: revisionRef.current || revision,
              });
              if (!res.ok) throw new Error(res.error);
              lastSelfSaveAtRef.current = Date.now();
              if (res.revision) {
                revisionRef.current = res.revision;
                setRevision(res.revision);
              }
              setContent(nextContent);
              setExternalConflict(false);
              await onRefreshDrafts?.();
            }}
            onRejectAiDraft={async (draftId) => {
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: "rejected",
                projectRoot,
              });
              if (!res.ok) throw new Error(res.error);
              await onRefreshDrafts?.();
            }}
            onRefineAiDraft={(aiDraft, instruction) => {
              const refinePrompt = `针对文件 \`${entry.relativePath}\` 的修订建议：\n原句：${aiDraft.originalText.slice(0, 320)}\n建议稿：${aiDraft.replacement.slice(0, 420)}\n\n请按以下要求继续调整并重新通过 \`veloom_propose_edit\` 提交修订草稿：${instruction}`;
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: entry.path,
                  label: `${entry.name} · 继续调整`,
                  prompt: refinePrompt,
                });
              } else {
                onAskAiForSelection(refinePrompt);
              }
            }}
            onSave={async (nextContent) => {
              if (retiredOrReloading()) throw new DOMException("已切换到磁盘版本", "AbortError");
              lastSelfSaveAtRef.current = Date.now();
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
            }}
            onDirtyChange={handleDirtyChange}
            onSelectionChange={handleTextSelection}
            onAskAiForSelection={(selected, instruction) => {
              const request = instruction
                ? `改写要求：${instruction}\n请直接针对这段文字按要求修订，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：`
                : "请帮我优化这段表达，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：";
              const prompt = `针对文件 \`${entry.relativePath}\` 中选中的片段：\n> ${selected.slice(0, 400)}\n\n${request}`;
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: entry.path,
                  label: `${entry.name} · 选区改写`,
                  prompt,
                });
              } else {
                onAskAiForSelection(prompt);
              }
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
            ext={entry.ext}
            compact
            initialMode={initialMode === "edit" || initialMode === "split" ? "edit" : "preview"}
            autoSaveScope="workbench"
            initialLine={location?.kind === "line" ? location.line : initialLine}
            lineSeq={lineSeq}
            lineLocation={location?.kind === "line" ? location : undefined}
            fileActions={fileActions}
            inlineAiStatus={inlineAiStatus}
            onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
            aiDrafts={fileDrafts}
            onAcceptAiDraft={async (aiDraft, nextContent) => {
              lastSelfSaveAtRef.current = Date.now();
              const res = await window.veloom.files.resolveDraft({
                draftId: aiDraft.draftId,
                status: "applied",
                projectRoot,
                nextContent,
                expectedRevision: revisionRef.current || revision,
              });
              if (!res.ok) throw new Error(res.error);
              lastSelfSaveAtRef.current = Date.now();
              if (res.revision) {
                revisionRef.current = res.revision;
                setRevision(res.revision);
              }
              setContent(nextContent);
              setExternalConflict(false);
              await onRefreshDrafts?.();
            }}
            onRejectAiDraft={async (draftId) => {
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: "rejected",
                projectRoot,
              });
              if (!res.ok) throw new Error(res.error);
              await onRefreshDrafts?.();
            }}
            onRefineAiDraft={(aiDraft, instruction) => {
              const refinePrompt = `针对文件 \`${entry.relativePath}\` 的修订建议：\n原句：${aiDraft.originalText.slice(0, 320)}\n建议稿：${aiDraft.replacement.slice(0, 420)}\n\n请按以下要求继续调整并重新通过 \`veloom_propose_edit\` 提交修订草稿：${instruction}`;
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: entry.path,
                  label: `${entry.name} · 继续调整`,
                  prompt: refinePrompt,
                });
              } else {
                onAskAiForSelection(refinePrompt);
              }
            }}
            onSave={async (nextContent) => {
              if (retiredOrReloading()) throw new DOMException("已切换到磁盘版本", "AbortError");
              lastSelfSaveAtRef.current = Date.now();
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
            }}
            onDirtyChange={handleDirtyChange}
            onSelectionChange={(anchor) => handleTextSelection(anchor?.text ?? "")}
            onAskAiForSelection={(prompt) => {
              if (onInlineAiRewrite) {
                void onInlineAiRewrite({
                  filePath: entry.path,
                  label: `${entry.name} · 选区改写`,
                  prompt,
                });
              } else {
                onAskAiForSelection(prompt);
              }
            }}
          />
        ) : (
          <div className="dp-image-view">
            <div className="file-preview-body">{content}</div>
            <footer className="vl-viewer-statusbar">
              <span className="vl-viewer-statusbar-left">
                <FileText size={12} />
                <span>{entry.ext ? entry.ext.replace(/^\./, "").toUpperCase() : "文件"}</span>
              </span>
              <span className="vl-viewer-statusbar-right">只读预览</span>
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}
