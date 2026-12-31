import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  SearchLocation,
  SpreadsheetPreviewData,
} from "@veloom/shared";
import { FileText } from "lucide-react";
import type React from "react";
import { useT } from "../app/UseLocale.js";
import { ArchivePreviewStage } from "./ArchivePreviewStage.js";
import type { AutoSaveScope } from "./AutoSaveRegistry.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { EmlPreviewStage } from "./EmlPreviewStage.js";
import type { EmlPreviewData, ZipArchivePreviewData } from "./ExtraFormatTypes.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import {
  ChartPreviewCanvas,
  CodeFileEditor,
  MarkdownEditor,
  MindMapCanvas,
  OfficeDocPreview,
  SpreadsheetPreview,
} from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { MediaPreviewStage } from "./MediaPreviewStage.js";
import type { OfficeAnchorPayload } from "./OfficeDocPreview.js";
import type { PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";

export interface DocumentPreviewStageProps {
  projectId?: string | null;
  projectRoot: string;
  entry: FileEntry;
  initialMode: MarkdownEditorMode;
  initialLine?: number;
  lineSeq?: number;
  location?: SearchLocation;
  loading: boolean;
  errorText: string | null;
  content: string;
  spreadsheetData: SpreadsheetPreviewData | null;
  officeData: OfficePreviewData | null;
  imageData: { dataUrl: string; size: number; mimeType: string } | null;
  zipData?: ZipArchivePreviewData | null;
  emlData?: EmlPreviewData | null;
  imageZoom: number;
  onImageZoomChange: (zoom: number) => void;
  editorGeneration: number;
  isMap: boolean;
  isChart: boolean;
  isSheet: boolean;
  isCsvOrTsv: boolean;
  csvSourceMode: boolean;
  isOffice: boolean;
  isArchive?: boolean;
  isEmail?: boolean;
  isImage: boolean;
  isVideo: boolean;
  isAudio: boolean;
  isTextEditable: boolean;
  isMarkdownDoc: boolean;
  tabAutoSaveScope: AutoSaveScope;
  fileActions: React.ReactNode;
  mediaMeta: string | null;
  fileDrafts: CanvasDraftRecord[];
  inlineAiStatus: DocumentAiStatus | null;
  onOpenInlineAiReply?: (filePath: string) => void;
  onRetryLoad: () => Promise<boolean>;
  onReloadAfterEdit: () => Promise<boolean>;
  onResolveMindMapAiDraft: (draftId: string, accept: boolean, mergedJson?: string) => Promise<void>;
  onSaveText: (nextContent: string) => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  onMindMapAnchor: (
    anchor: { nodeId?: string; nodeIds?: string[]; nodePath: string[]; summary: string } | null
  ) => void;
  onChartAnchorChange: (summary: string | null) => void;
  onSheetRange: (anchor: { range: string; previewText: string } | null) => void;
  onOfficeAnchor: (anchor: OfficeAnchorPayload | null) => void;
  onTextSelection: (selectedText: string) => void;
  onAskAiForSelection: (promptText: string) => void;
  onSendMindMapSelection?: (nodeIds: string[]) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
  onAskMindMapBranch: (promptText: string) => void;
  onAskSelectionRewrite: (promptText: string) => void;
  onAcceptAiDraft: (draft: CanvasDraftRecord, nextContent: string) => Promise<void>;
  onRejectAiDraft: (draftId: string) => Promise<void>;
  onRefineAiDraft: (draft: CanvasDraftRecord, instruction: string) => void;
  onExitCsvSourceMode: () => void;
  onEnterCsvSourceMode: () => void;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function DocumentPreviewStage({
  projectId = null,
  projectRoot,
  entry,
  initialMode,
  initialLine,
  lineSeq,
  location,
  loading,
  errorText,
  content,
  spreadsheetData,
  officeData,
  imageData,
  zipData = null,
  emlData = null,
  imageZoom,
  onImageZoomChange,
  editorGeneration,
  isMap,
  isChart,
  isSheet,
  isCsvOrTsv,
  csvSourceMode,
  isOffice,
  isArchive = false,
  isEmail = false,
  isImage,
  isVideo,
  isAudio,
  isTextEditable,
  isMarkdownDoc,
  tabAutoSaveScope,
  fileActions,
  mediaMeta,
  fileDrafts,
  inlineAiStatus,
  onOpenInlineAiReply,
  onRetryLoad,
  onReloadAfterEdit,
  onResolveMindMapAiDraft,
  onSaveText,
  onDirtyChange,
  onMindMapAnchor,
  onChartAnchorChange,
  onSheetRange,
  onOfficeAnchor,
  onTextSelection,
  onAskAiForSelection,
  onSendMindMapSelection,
  onAskAiScoped,
  onAskMindMapBranch,
  onAskSelectionRewrite,
  onAcceptAiDraft,
  onRejectAiDraft,
  onRefineAiDraft,
  onExitCsvSourceMode,
  onEnterCsvSourceMode,
  onOpenLocalFile,
  onOpenWebUrl,
}: DocumentPreviewStageProps) {
  const { t } = useT();

  if (loading) {
    return <div className="dp-placeholder">{t("cm.doc.loadingFile")}</div>;
  }

  if (errorText) {
    return (
      <div className="dp-placeholder">
        <span>{t("cm.doc.readFailed", { message: errorText })}</span>
        <button type="button" className="btn-ghost mm-tool-btn" onClick={() => void onRetryLoad()}>
          {t("cm.doc.reloadFile")}
        </button>
      </div>
    );
  }

  if (isMap) {
    return (
      <MindMapCanvas
        onReload={onRetryLoad}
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
        onResolveAiDraft={onResolveMindMapAiDraft}
        onSave={onSaveText}
        onDirtyChange={onDirtyChange}
        onAnchorChange={onMindMapAnchor}
        onSendSelectionToAi={(promptText, nodeIds) => {
          if (onSendMindMapSelection && nodeIds && nodeIds.length > 0) {
            onSendMindMapSelection(nodeIds);
          } else {
            onAskAiForSelection(promptText);
          }
        }}
        onAskAiForBranch={onAskMindMapBranch}
        onOpenLocalFile={onOpenLocalFile}
        onOpenWebUrl={onOpenWebUrl}
      />
    );
  }

  if (isChart) {
    return (
      <ChartPreviewCanvas
        fileName={entry.name}
        filePath={entry.path}
        relativePath={entry.relativePath}
        rawContent={content}
        compact
        fileActions={fileActions}
        onAnchorChange={onChartAnchorChange}
        onAskAiForSelection={onAskAiForSelection}
      />
    );
  }

  if (isSheet && csvSourceMode) {
    return (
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
        onBack={onExitCsvSourceMode}
        inlineAiStatus={inlineAiStatus}
        onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
        aiDrafts={fileDrafts}
        onAcceptAiDraft={onAcceptAiDraft}
        onRejectAiDraft={onRejectAiDraft}
        onRefineAiDraft={onRefineAiDraft}
        onSave={onSaveText}
        onDirtyChange={onDirtyChange}
        onSelectionChange={(anchor) => onTextSelection(anchor?.text ?? "")}
        onAskAiForSelection={onAskSelectionRewrite}
      />
    );
  }

  if (isSheet && spreadsheetData) {
    return (
      <SpreadsheetPreview
        relativePath={entry.relativePath}
        fileName={entry.name}
        data={spreadsheetData}
        target={location?.kind === "spreadsheet" ? location : undefined}
        filePath={entry.path}
        projectRoot={projectRoot}
        onReloadFromDisk={onReloadAfterEdit}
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
                  onSelect: onEnterCsvSourceMode,
                },
              ]
            : undefined
        }
        onRangeSelected={onSheetRange}
        onAskAiForRange={onAskAiForSelection}
        onAskAiScoped={onAskAiScoped}
        onDirtyChange={onDirtyChange}
      />
    );
  }

  if (isOffice && officeData) {
    return (
      <OfficeDocPreview
        relativePath={entry.relativePath}
        fileName={entry.name}
        filePath={entry.path}
        projectRoot={projectRoot}
        onReloadFromDisk={onReloadAfterEdit}
        data={officeData}
        location={location}
        compact
        fileActions={fileActions}
        onAnchorChange={onOfficeAnchor}
        onAskAi={onAskAiForSelection}
        onAskAiScoped={onAskAiScoped}
        onDirtyChange={onDirtyChange}
      />
    );
  }

  if (isArchive) {
    return (
      <ArchivePreviewStage
        filePath={entry.path}
        projectRoot={projectRoot}
        fileName={entry.name}
        data={zipData}
        compact
      />
    );
  }

  if (isEmail) {
    return (
      <EmlPreviewStage
        filePath={entry.path}
        projectRoot={projectRoot}
        fileName={entry.name}
        data={emlData}
        compact
      />
    );
  }

  if (isImage && imageData) {
    return (
      <div className="dp-image-view">
        <ImageZoomStage
          src={imageData.dataUrl}
          alt={entry.name}
          compact
          zoom={imageZoom}
          onZoomChange={onImageZoomChange}
        />
        <footer className="vl-viewer-statusbar">
          <span className="vl-viewer-statusbar-left">{mediaMeta || t("cm.doc.imageLabel")}</span>
          <span className="vl-viewer-statusbar-right">
            {t("cm.doc.zoomReadOnly", { percent: Math.round(imageZoom * 100) })}
          </span>
        </footer>
      </div>
    );
  }

  if (isVideo || isAudio) {
    return (
      <MediaPreviewStage
        kind={isVideo ? "video" : "audio"}
        projectRoot={projectRoot}
        filePath={entry.path}
        fileName={entry.name}
        statusLeft={mediaMeta || t(isVideo ? "cm.doc.videoLabel" : "sf.picker.kind.audio")}
        statusRight={t("cm.doc.readOnlyPreview")}
        seekToSeconds={location?.kind === "audio" ? location.seconds : undefined}
        seekSeq={lineSeq}
      />
    );
  }

  if (isMarkdownDoc) {
    return (
      <MarkdownEditor
        initialLine={location?.kind === "line" ? location.line : initialLine}
        lineSeq={lineSeq}
        lineLocation={location?.kind === "line" ? location : undefined}
        audioLocation={location?.kind === "audio" ? location : undefined}
        audioSeq={lineSeq}
        key={entry.path}
        value={content}
        documentTitle={entry.name}
        documentFilePath={entry.path}
        projectRoot={projectRoot}
        projectId={projectId}
        isMarkdown
        compact
        initialMode={initialMode}
        autoSaveScope={tabAutoSaveScope}
        fileActions={fileActions}
        aiDrafts={fileDrafts}
        inlineAiStatus={inlineAiStatus}
        onOpenInlineAiReply={onOpenInlineAiReply ? () => onOpenInlineAiReply(entry.path) : undefined}
        onAcceptAiDraft={onAcceptAiDraft}
        onRejectAiDraft={onRejectAiDraft}
        onRefineAiDraft={onRefineAiDraft}
        onSave={onSaveText}
        onDirtyChange={onDirtyChange}
        onSelectionChange={onTextSelection}
        onAskAiForSelection={(selected, instruction) => {
          const request = instruction
            ? t("cm.doc.rewriteWithInstruction", { instruction })
            : t("cm.doc.rewriteOptimize");
          const prompt = t("cm.doc.selectionRewritePrompt", {
            path: entry.relativePath,
            selected: selected.slice(0, 400),
            request,
          });
          onAskSelectionRewrite(prompt);
        }}
        onOpenLocalFile={onOpenLocalFile}
        onOpenWebUrl={onOpenWebUrl}
      />
    );
  }

  if (isTextEditable) {
    return (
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
        onAcceptAiDraft={onAcceptAiDraft}
        onRejectAiDraft={onRejectAiDraft}
        onRefineAiDraft={onRefineAiDraft}
        onSave={onSaveText}
        onDirtyChange={onDirtyChange}
        onSelectionChange={(anchor) => onTextSelection(anchor?.text ?? "")}
        onAskAiForSelection={onAskSelectionRewrite}
      />
    );
  }

  return (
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
  );
}
