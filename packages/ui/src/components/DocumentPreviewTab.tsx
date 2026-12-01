import React, { useCallback, useEffect, useState } from "react";
import {
  FolderOpen,
  FolderTree,
  Layers,
  Maximize2,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  buildLocalMediaUrl,
  isImageMediaExt,
  isVideoMediaExt,
} from "../../../shared/src/media-portals.js";
import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  SpreadsheetPreviewData,
} from "../../../shared/src/types.js";
import { MarkdownEditor, MindMapCanvas, OfficeDocPreview } from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

interface DocumentPreviewTabProps {
  projectRoot: string;
  entry: FileEntry;
  initialMode?: MarkdownEditorMode;
  active: boolean;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  onOpenFileTree?: () => void;
  onOpenCatalog?: () => void;
  onOpenInSpace?: (filePath: string) => void;
  onAskAiForSelection: (promptText: string) => void;
  fileDrafts?: CanvasDraftRecord[];
  onRefreshDrafts?: () => Promise<void>;
}

const TEXT_EXTS = new Set([
  ".md",
  ".txt",
  ".json",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".css",
  ".html",
  ".yml",
  ".yaml",
  ".sql",
  ".sh",
  ".py",
  ".toml",
  ".xml",
  ".env",
]);

const OFFICE_DOC_EXTS = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt"]);

function isMindMapFile(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".mindmap.json") || lower.endsWith(".vmap.json") || lower.endsWith(".mm.json");
}

function isSpreadsheetFile(ext: string): boolean {
  return ext === ".xlsx" || ext === ".csv";
}

function isOfficeDocFile(ext: string): boolean {
  return OFFICE_DOC_EXTS.has(ext);
}

function isImageFile(ext: string): boolean {
  return isImageMediaExt(ext);
}

function isVideoFile(ext: string): boolean {
  return isVideoMediaExt(ext);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DocumentPreviewTab({
  projectRoot,
  entry,
  initialMode = "preview",
  active,
  fileChangedSignal,
  onDirtyChange,
  onOpenLocalFile,
  onOpenWebUrl,
  onOpenFileTree,
  onOpenCatalog,
  onOpenInSpace,
  onAskAiForSelection,
  fileDrafts = [],
  onRefreshDrafts,
}: DocumentPreviewTabProps) {
  const [content, setContent] = useState("");
  const [revision, setRevision] = useState("");
  const [spreadsheetData, setSpreadsheetData] = useState<SpreadsheetPreviewData | null>(null);
  const [officeData, setOfficeData] = useState<OfficePreviewData | null>(null);
  const [imageData, setImageData] = useState<{ dataUrl: string; size: number; mimeType: string } | null>(null);
  const [imageZoom, setImageZoom] = useState(1);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [externalConflict, setExternalConflict] = useState(false);

  const isMap = isMindMapFile(entry.name);
  const isSheet = isSpreadsheetFile(entry.ext);
  const isOffice = isOfficeDocFile(entry.ext);
  const isImage = isImageFile(entry.ext);
  const isVideo = isVideoFile(entry.ext);
  const isTextEditable =
    !isMap && !isSheet && !isOffice && !isImage && !isVideo && (TEXT_EXTS.has(entry.ext) || entry.ext === "");

  const loadContent = useCallback(async () => {
    setLoading(true);
    setErrorText(null);
    setExternalConflict(false);
    try {
      if (isMap || isTextEditable) {
        const res = await window.veloom.files.readText(entry.path, projectRoot);
        setContent(res.content);
        setRevision(res.revision);
        setSpreadsheetData(null);
        setOfficeData(null);
        setImageData(null);
      } else if (isSheet) {
        const data = await window.veloom.files.readSpreadsheet(entry.path, projectRoot);
        setSpreadsheetData(data);
        setOfficeData(null);
        setImageData(null);
      } else if (isOffice) {
        const data = await window.veloom.files.readOfficePreview(entry.path, projectRoot);
        setOfficeData(data);
        setSpreadsheetData(null);
        setImageData(null);
      } else if (isImage) {
        const data = await window.veloom.files.readImageDataUrl(entry.path, projectRoot);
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
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [entry.path, entry.ext, entry.relativePath, isImage, isMap, isOffice, isSheet, isTextEditable, isVideo, projectRoot]);

  useEffect(() => {
    void loadContent();
  }, [loadContent]);

  // Sync active canvas state & file watcher whenever this preview tab becomes active
  useEffect(() => {
    if (!active) return;
    void window.veloom.files.watchFile(entry.path, projectRoot).catch(() => {});
    return () => {
      void window.veloom.files.unwatchFile();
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
          ? officeData?.kind ?? "office"
          : entry.ext === ".md"
            ? "markdown"
            : isTextEditable
              ? "text"
              : "other";
    void window.veloom.files.setActiveCanvas(projectRoot, {
      filePath: entry.path,
      targetId: entry.relativePath,
      title: entry.name,
      kind: canvasKind,
      revision: isMap || isTextEditable ? revision : undefined,
    }).catch(() => {});
  }, [active, loading, errorText, entry.path, entry.relativePath, entry.name, entry.ext, isMap, isOffice, isSheet, isTextEditable, officeData?.kind, projectRoot, revision]);

  // Handle external disk updates
  useEffect(() => {
    if (!fileChangedSignal || fileChangedSignal.filePath !== entry.path) return;
    if (dirty) {
      setExternalConflict(true);
      return;
    }
    void loadContent().then(() => {
      setNoticeText("文件已在磁盘上更新，已自动刷新");
      setTimeout(() => setNoticeText(null), 2600);
    });
  }, [fileChangedSignal?.seq]);

  const handleDirtyChange = useCallback(
    (nextDirty: boolean) => {
      setDirty(nextDirty);
      onDirtyChange?.(nextDirty);
    },
    [onDirtyChange]
  );

  const handleTextSelection = useCallback(
    (selectedText: string) => {
      if (!active) return;
      void window.veloom.files.setActiveCanvas(projectRoot, {
        filePath: entry.path,
        targetId: entry.relativePath,
        title: entry.name,
        kind: entry.ext === ".md" ? "markdown" : "text",
        selectedText: selectedText || undefined,
        revision,
      }).catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name, entry.ext, revision]
  );

  const handleMindMapAnchor = useCallback(
    (anchor: { nodeId: string; nodePath: string[]; summary: string } | null) => {
      if (!active) return;
      void window.veloom.files.setActiveCanvas(projectRoot, {
        filePath: entry.path,
        targetId: entry.relativePath,
        title: entry.name,
        kind: "mindmap",
        mindmapNodeId: anchor?.nodeId,
        mindmapNodePath: anchor?.nodePath,
        selectedText: anchor?.summary,
        revision,
      }).catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name, revision]
  );

  const handleSheetRange = useCallback(
    (anchor: { range: string; previewText: string } | null) => {
      if (!active) return;
      void window.veloom.files.setActiveCanvas(projectRoot, {
        filePath: entry.path,
        targetId: entry.relativePath,
        title: entry.name,
        kind: "spreadsheet",
        sheetRange: anchor?.range,
        selectedText: anchor?.previewText,
      }).catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name]
  );

  const handleOfficeAnchor = useCallback(
    (anchor: OfficeAnchorPayload | null) => {
      if (!active) return;
      void window.veloom.files.setActiveCanvas(projectRoot, {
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
      }).catch(() => {});
    },
    [active, projectRoot, entry.path, entry.relativePath, entry.name, officeData?.kind]
  );

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      <div className="dp-subbar">
        <span className="dp-path" title={entry.path}>
          {entry.relativePath}
          {dirty && <span className="dp-dirty-dot" title="有未保存修改">●</span>}
        </span>
        <div className="dp-subbar-actions">
          {onOpenCatalog && (
            <button
              type="button"
              className="icon-btn-sm"
              title="切换到项目内容索引"
              onClick={onOpenCatalog}
            >
              <Layers size={13} />
            </button>
          )}
          {onOpenFileTree && (
            <button
              type="button"
              className="icon-btn-sm"
              title="在本地文件树中定位此文件"
              onClick={onOpenFileTree}
            >
              <FolderTree size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn-sm"
            title="在访达中显示"
            onClick={() => void window.veloom.files.revealInFinder(entry.path, projectRoot)}
          >
            <FolderOpen size={13} />
          </button>
          {onOpenInSpace && (
            <button
              type="button"
              className="icon-btn-sm"
              title="在「空间」全宽打开编辑"
              onClick={() => onOpenInSpace(entry.path)}
            >
              <Maximize2 size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn-sm"
            title="从磁盘重新读取"
            onClick={() => void loadContent()}
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {externalConflict && (
        <div className="disk-conflict-banner">
          <span>该文件已在磁盘上被外部更新，当前有未保存改动：</span>
          <div className="disk-conflict-actions">
            <button type="button" className="btn-primary mm-tool-btn" onClick={() => void loadContent()}>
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

      {noticeText && <div className="draft-feedback">{noticeText}</div>}

      <div className="dp-body">
        {loading ? (
          <div className="dp-placeholder">正在读取文件…</div>
        ) : errorText ? (
          <div className="dp-placeholder">读取失败：{errorText}</div>
        ) : isMap ? (
          <MindMapCanvas
            filePath={entry.path}
            relativePath={entry.relativePath}
            fileName={entry.name}
            rawContent={content}
            compact
            aiDrafts={fileDrafts}
            onResolveAiDraft={async (draftId, accept, mergedJson) => {
              const res = await window.veloom.files.resolveDraft({
                draftId,
                status: accept ? "applied" : "rejected",
                projectRoot,
                nextContent: accept ? mergedJson : undefined,
                expectedRevision: revision,
              });
              if (!res.ok) throw new Error(res.error);
              if (accept && mergedJson && res.revision) {
                setContent(mergedJson);
                setRevision(res.revision);
                setExternalConflict(false);
              }
              await onRefreshDrafts?.();
            }}
            onSave={async (nextJson) => {
              const saved = await window.veloom.files.writeText(entry.path, projectRoot, nextJson, revision);
              setRevision(saved.revision);
              setContent(nextJson);
              setExternalConflict(false);
            }}
            onDirtyChange={handleDirtyChange}
            onAnchorChange={handleMindMapAnchor}
            onAskAiForBranch={onAskAiForSelection}
            onOpenLocalFile={onOpenLocalFile}
            onOpenWebUrl={onOpenWebUrl}
          />
        ) : isSheet && spreadsheetData ? (
          <SpreadsheetPreview
            relativePath={entry.relativePath}
            data={spreadsheetData}
            onRangeSelected={handleSheetRange}
            onAskAiForRange={onAskAiForSelection}
          />
        ) : isOffice && officeData ? (
          <OfficeDocPreview
            relativePath={entry.relativePath}
            data={officeData}
            compact
            onAnchorChange={handleOfficeAnchor}
            onAskAi={onAskAiForSelection}
          />
        ) : isImage && imageData ? (
          <div className="dp-image-view">
            <div className="dp-image-toolbar">
              <span className="pill-tag">{imageData.mimeType}</span>
              <span className="pill-tag">{formatSize(imageData.size)}</span>
              <div style={{ flex: 1 }} />
              <button
                type="button"
                className="icon-btn-sm"
                title="缩小"
                onClick={() => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
              >
                <ZoomOut size={13} />
              </button>
              <span className="dp-zoom-label">{Math.round(imageZoom * 100)}%</span>
              <button
                type="button"
                className="icon-btn-sm"
                title="放大"
                onClick={() => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
              >
                <ZoomIn size={13} />
              </button>
            </div>
            <div className="dp-image-stage">
              <img
                src={imageData.dataUrl}
                alt={entry.name}
                style={{ transform: `scale(${imageZoom})`, transformOrigin: "center top" }}
              />
            </div>
          </div>
        ) : isVideo ? (
          <div className="dp-image-view">
            <div className="dp-image-toolbar">
              <span className="pill-tag">{entry.ext.replace(/^\./, "").toUpperCase() || "VIDEO"}</span>
              {entry.size > 0 && <span className="pill-tag">{formatSize(entry.size)}</span>}
              <div style={{ flex: 1 }} />
            </div>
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
          </div>
        ) : isTextEditable ? (
          <MarkdownEditor
            key={entry.path}
            value={content}
            documentTitle={entry.name}
            documentFilePath={entry.path}
            projectRoot={projectRoot}
            isMarkdown={entry.ext === ".md"}
            compact
            initialMode={initialMode}
            aiDrafts={fileDrafts}
            onAcceptAiDraft={async (aiDraft, nextContent) => {
              const res = await window.veloom.files.resolveDraft({
                draftId: aiDraft.draftId,
                status: "applied",
                projectRoot,
                nextContent,
                expectedRevision: revision,
              });
              if (!res.ok) throw new Error(res.error);
              if (res.revision) setRevision(res.revision);
              setContent(nextContent);
              setExternalConflict(false);
              await onRefreshDrafts?.();
            }}
            onRejectAiDraft={async (draftId) => {
              const res = await window.veloom.files.resolveDraft({ draftId, status: "rejected", projectRoot });
              if (!res.ok) throw new Error(res.error);
              await onRefreshDrafts?.();
            }}
            onRefineAiDraft={(aiDraft, instruction) => {
              onAskAiForSelection(
                `针对文件 \`${entry.relativePath}\` 的修订建议：\n原句：${aiDraft.originalText.slice(0, 320)}\n建议稿：${aiDraft.replacement.slice(0, 420)}\n\n请按以下要求继续调整并重新通过 \`veloom_propose_edit\` 提交修订草稿：${instruction}`
              );
            }}
            onSave={async (nextContent) => {
              const saved = await window.veloom.files.writeText(entry.path, projectRoot, nextContent, revision);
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
              onAskAiForSelection(
                `针对文件 \`${entry.relativePath}\` 中选中的片段：\n> ${selected.slice(0, 400)}\n\n${request}`
              );
            }}
            onOpenLocalFile={onOpenLocalFile}
            onOpenWebUrl={onOpenWebUrl}
          />
        ) : (
          <div className="file-preview-body">{content}</div>
        )}
      </div>
    </div>
  );
}
