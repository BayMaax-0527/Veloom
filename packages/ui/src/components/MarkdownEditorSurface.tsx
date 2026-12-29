import type { SearchLocation } from "@veloom/shared";
import type React from "react";
import { useRef } from "react";
import { useT } from "../app/UseLocale.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import {
  type FloatingSelectionAnchor,
  getWindowSelectionAnchor,
  rectToFloatingAnchor,
} from "./FloatingSelectionBar.js";
import { DocumentMarkdown } from "./markdown/DocumentMarkdown.js";
import {
  captureSelectedTextAsTodo,
  captureSelectedTextToLoom,
  type HeadingItem,
  type MarkdownEditorMode,
} from "./markdown/MarkdownEditorHelpers.js";
import {
  MarkdownFindReplaceBar,
  MarkdownOutlineSidebar,
  MarkdownSelectionBar,
} from "./markdown/MarkdownEditorOverlays.js";
import type { useMarkdownSourceOps } from "./markdown/MarkdownEditorSourceOps.js";
import { RichMarkdownSurface, type RichMarkdownSurfaceHandle } from "./markdown/RichMarkdownSurface.js";

export interface MarkdownEditorSurfaceProps {
  mode: MarkdownEditorMode;
  isMarkdown: boolean;
  isRichMode: boolean;
  isManaged: boolean;
  managedPreview?: (body: string) => React.ReactNode;
  compact: boolean;
  draft: string;
  header: string;
  body: string;
  effectiveDocumentTitle: string;
  effectivePlaceholder: string;
  documentFilePath?: string;
  projectRoot?: string;
  toolbarHost: HTMLDivElement | null;
  showFind: boolean;
  onCloseFind: () => void;
  onOpenFind: () => void;
  showOutline: boolean;
  revisionActive: boolean;
  headings: HeadingItem[];
  minHeadingLevel: number;
  selectedText: string;
  effectiveAiStatus: DocumentAiStatus | null;
  enableTimestampLinks: boolean;
  sourceOps: ReturnType<typeof useMarkdownSourceOps>;
  bodyHostRef: React.RefObject<HTMLDivElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  previewRef: React.RefObject<HTMLDivElement | null>;
  richRef: React.RefObject<RichMarkdownSurfaceHandle | null>;
  onTimestampClick: (event: React.MouseEvent<HTMLDivElement>) => void;
  onBodyBlurCapture: (event: React.FocusEvent<HTMLDivElement>) => void;
  onCommitChange: (next: string, forceHistory?: boolean) => void;
  onSaveShortcut: () => void;
  onSelectionChange: (text: string) => void;
  onBrowseAiChanges: () => void;
  onOpenInlineAiReply?: () => void;
  onAskHere?: (selectedText: string) => void;
  onAskAiForSelection?: (selectedText: string, instruction?: string, selectionStart?: number) => void;
  onCopyBlockLink?: (anchor: string) => void;
  onOpenAttachmentPicker?: () => void;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function MarkdownEditorSurface({
  mode,
  isMarkdown,
  isRichMode,
  isManaged,
  managedPreview,
  compact,
  draft,
  header,
  body,
  effectiveDocumentTitle,
  effectivePlaceholder,
  documentFilePath,
  projectRoot,
  toolbarHost,
  showFind,
  onCloseFind,
  onOpenFind,
  showOutline,
  revisionActive,
  headings,
  minHeadingLevel,
  selectedText,
  effectiveAiStatus,
  enableTimestampLinks,
  sourceOps,
  bodyHostRef,
  textareaRef,
  previewRef,
  richRef,
  onTimestampClick,
  onBodyBlurCapture,
  onCommitChange,
  onSaveShortcut,
  onSelectionChange,
  onBrowseAiChanges,
  onOpenInlineAiReply,
  onAskHere,
  onAskAiForSelection,
  onCopyBlockLink,
  onOpenAttachmentPicker,
  onOpenLocalFile,
  onOpenWebUrl,
}: MarkdownEditorSurfaceProps) {
  const { t } = useT();
  const selectionAnchorRectRef = useRef<FloatingSelectionAnchor | null>(null);

  return (
    <>
      <div
        ref={bodyHostRef}
        className={`mde-body mode-${mode} ${showOutline ? "with-outline" : ""} ${revisionActive ? "in-revision" : ""}`}
        onClick={onTimestampClick}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          const target = e.target as HTMLElement | null;
          const btn = target?.closest<HTMLElement>("[data-doc-ts-sec]");
          if (btn && btn.tagName !== "BUTTON") {
            e.preventDefault();
            btn.click();
          }
        }}
        onBlurCapture={onBodyBlurCapture}
      >
        {showFind && !isRichMode && (
          <MarkdownFindReplaceBar
            findQuery={sourceOps.findQuery}
            replaceQuery={sourceOps.replaceQuery}
            matchCount={sourceOps.matchOffsets.length}
            activeMatchIdx={sourceOps.activeMatchIdx}
            onFindQueryChange={sourceOps.setFindQuery}
            onReplaceQueryChange={sourceOps.setReplaceQuery}
            onJumpMatch={sourceOps.jumpMatch}
            onReplaceCurrent={sourceOps.handleReplaceCurrent}
            onReplaceAll={sourceOps.handleReplaceAll}
            onClose={onCloseFind}
          />
        )}

        {showOutline && (
          <MarkdownOutlineSidebar
            headings={headings}
            minHeadingLevel={minHeadingLevel}
            onJumpToHeading={sourceOps.jumpToHeading}
          />
        )}

        {isRichMode && (
          <RichMarkdownSurface
            ref={richRef}
            value={body}
            isolateResources={isManaged}
            documentTitle={effectiveDocumentTitle}
            toolbarHost={toolbarHost}
            onAskHere={onAskHere}
            inlineAiStatus={effectiveAiStatus}
            onBrowseAiChanges={onBrowseAiChanges}
            onOpenInlineAiReply={onOpenInlineAiReply}
            documentFilePath={documentFilePath}
            projectRoot={projectRoot}
            compact={compact}
            placeholder={effectivePlaceholder}
            showFind={showFind}
            onCloseFind={onCloseFind}
            onChange={(next) => {
              const separator =
                header && next && !header.endsWith("\n") ? (header.includes("\r\n") ? "\r\n" : "\n") : "";
              onCommitChange(header + separator + next, false);
            }}
            onSaveShortcut={onSaveShortcut}
            onOpenFindShortcut={onOpenFind}
            onSelectionChange={onSelectionChange}
            onAskAiForSelection={onAskAiForSelection}
            onCopyBlockLink={onCopyBlockLink}
            onOpenAttachmentPicker={onOpenAttachmentPicker}
            onOpenLocalFile={onOpenLocalFile}
            onOpenWebUrl={onOpenWebUrl}
          />
        )}

        {(mode === "edit" || mode === "split") && (
          <textarea
            ref={textareaRef}
            className="mde-textarea"
            aria-label={isManaged ? t("cc.mdEditor.bodyAria") : undefined}
            value={draft}
            placeholder={effectivePlaceholder}
            spellCheck={false}
            onChange={(e) => sourceOps.changeSource(e.target.value)}
            onKeyDown={sourceOps.handleEditorKeyDown}
            onSelect={sourceOps.handleEditorSelect}
            onMouseUp={(e) => {
              selectionAnchorRectRef.current = {
                top: e.clientY - 12,
                bottom: e.clientY + 12,
                left: e.clientX,
                right: e.clientX,
              };
              sourceOps.handleEditorSelect();
            }}
          />
        )}

        {(mode === "preview" || mode === "split") && (
          <div
            ref={previewRef}
            className="mde-preview"
            onMouseUp={() => {
              selectionAnchorRectRef.current = getWindowSelectionAnchor();
              sourceOps.syncPreviewSelection();
            }}
            onKeyUp={() => {
              selectionAnchorRectRef.current = getWindowSelectionAnchor();
              sourceOps.syncPreviewSelection();
            }}
          >
            {managedPreview ? (
              managedPreview(body)
            ) : isMarkdown ? (
              <DocumentMarkdown
                trackSourcePositions={Boolean(onAskAiForSelection)}
                enableTimestampLinks={enableTimestampLinks}
                content={body || t("cc.mdEditor.emptyDoc")}
                documentFilePath={documentFilePath}
                projectRoot={projectRoot}
                onOpenLocalFile={onOpenLocalFile}
                onOpenWebUrl={onOpenWebUrl}
              />
            ) : (
              <pre className="space-code-view">{draft}</pre>
            )}
          </div>
        )}
      </div>

      {selectedText && !isRichMode && !isManaged && (
        <MarkdownSelectionBar
          selectedLength={selectedText.length}
          repositionKey={`${mode}:${selectedText.length}`}
          boundaryRef={mode === "preview" ? previewRef : bodyHostRef}
          getAnchor={() =>
            mode === "preview"
              ? (getWindowSelectionAnchor() ?? selectionAnchorRectRef.current)
              : (selectionAnchorRectRef.current ??
                rectToFloatingAnchor(textareaRef.current?.getBoundingClientRect()))
          }
          onClear={() => {
            window.getSelection()?.removeAllRanges();
            onSelectionChange("");
          }}
          onSaveAsTodo={() => {
            const text = mode === "preview" ? sourceOps.currentPreviewSelection(selectedText) : selectedText;
            void captureSelectedTextAsTodo(text, effectiveDocumentTitle);
          }}
          onSendToLoom={() => {
            const text = mode === "preview" ? sourceOps.currentPreviewSelection(selectedText) : selectedText;
            void captureSelectedTextToLoom(text, effectiveDocumentTitle);
          }}
          onAskHere={
            onAskHere
              ? () =>
                  onAskHere(
                    mode === "preview" ? sourceOps.currentPreviewSelection(selectedText) : selectedText
                  )
              : undefined
          }
          onAskAiForSelection={
            onAskAiForSelection
              ? () =>
                  onAskAiForSelection(selectedText, undefined, sourceOps.selectedSourceStart(selectedText))
              : undefined
          }
        />
      )}
    </>
  );
}
