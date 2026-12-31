import type React from "react";
import {
  AlignCenter,
  ArrowLeft,
  Bold,
  Check,
  CheckSquare,
  Code,
  Code2,
  Columns2,
  Copy,
  Download,
  Edit3,
  FileDiff,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Headphones,
  Highlighter,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTree,
  Loader2,
  Mic,
  Minus,
  Paperclip,
  Printer,
  Quote,
  Redo2,
  Search,
  Sparkles,
  Strikethrough,
  Table2,
  Underline,
  Undo2,
  Wand2,
} from "lucide-react";
import { useT } from "../../app/UseLocale.js";
import type { MarkdownExportFormat } from "./Export.js";
import { MarkdownDocDictationCapsule } from "./MarkdownDocAudioBar.js";
import { SOURCE_TOOL_PRIORITY, type MarkdownEditorMode } from "./MarkdownEditorHelpers.js";
import type { DocDictationController } from "./UseDocDictation.js";
import { EditorToolStrip, ResponsiveToolbarActions, type ToolbarActionItem } from "../EditorTools.js";
import { DocumentAiStatusCapsule, type DocumentAiStatus } from "../DocumentAiStatusCapsule.js";

export interface MarkdownEditorHeaderProps {
  mode: MarkdownEditorMode;
  isMarkdown: boolean;
  isRichMode: boolean;
  isSourceEditing: boolean;
  documentTitle: string;
  documentBadge?: string;
  dirty: boolean;
  saving: boolean;
  /** @deprecated Unused; kept optional for legacy callers. */
  savedTip?: boolean;
  copiedAll: boolean;
  exporting: boolean;
  recoveryPending: boolean;
  showOutline: boolean;
  showFind: boolean;
  revisionActive: boolean;
  canUndo: boolean;
  canRedo: boolean;
  backLabel: string;
  fileActions?: React.ReactNode;
  embeddedActions?: ToolbarActionItem[];
  manualSave?: boolean;
  headerStart?: React.ReactNode;
  effectiveAiStatus: DocumentAiStatus | null;
  browsedAi: boolean;
  setToolbarHost: (el: HTMLDivElement | null) => void;
  onBack?: () => void;
  onSetMode: (mode: MarkdownEditorMode) => void;
  onUndo: () => void;
  onRedo: () => void;
  onApplyWrap: (prefix: string, suffix: string, fallback: string) => void;
  onApplyLinePrefix: (prefix: string) => void;
  onInsertSnippet: (snippet: string) => void;
  onOpenAttachmentPicker?: () => void;
  onOpenImageUpload?: () => void;
  onBrowseAiChanges: () => void;
  onOpenInlineAiReply?: () => void;
  onTriggerRewriteDocument?: () => void;
  rewriteDocumentLabel?: string;
  rewriteDocumentActive?: boolean;
  onTriggerAskHere?: () => void;
  dictation?: DocDictationController;
  onToggleDictation?: () => void;
  hasLinkedAudio?: boolean;
  audioCardActive?: boolean;
  onToggleAudioCard?: () => void;
  onIngestToLoomi?: () => void;
  ingestingToLoomi?: boolean;
  onToggleOutline: () => void;
  onToggleFind: () => void;
  onToggleRevisionMode: () => void;
  onCopyMarkdown: () => void;
  onExport: (format: MarkdownExportFormat) => void;
  onSave: () => void;
}

export function MarkdownEditorHeader({
  mode,
  isMarkdown,
  isRichMode,
  isSourceEditing,
  documentTitle,
  documentBadge,
  dirty,
  saving,
  copiedAll,
  exporting,
  recoveryPending,
  showOutline,
  showFind,
  revisionActive,
  canUndo,
  canRedo,
  backLabel,
  fileActions,
  embeddedActions,
  manualSave,
  headerStart,
  effectiveAiStatus,
  browsedAi,
  setToolbarHost,
  onBack,
  onSetMode,
  onUndo,
  onRedo,
  onApplyWrap,
  onApplyLinePrefix,
  onInsertSnippet,
  onOpenAttachmentPicker,
  onOpenImageUpload,
  onBrowseAiChanges,
  onOpenInlineAiReply,
  onTriggerRewriteDocument,
  rewriteDocumentLabel,
  rewriteDocumentActive = false,
  onTriggerAskHere,
  dictation,
  onToggleDictation,
  hasLinkedAudio = false,
  audioCardActive = false,
  onToggleAudioCard,
  onIngestToLoomi,
  ingestingToLoomi = false,
  onToggleOutline,
  onToggleFind,
  onToggleRevisionMode,
  onCopyMarkdown,
  onExport,
  onSave,
}: MarkdownEditorHeaderProps) {
  const { t } = useT();
  const exportSubmenu: ToolbarActionItem[] = isMarkdown
    ? (
        [
          ["docx", "mr.header.exportWord"],
          ["pdf", "mr.header.exportPdf"],
          ["png", "mr.header.exportPng"],
          ["html", "mr.header.exportHtml"],
          ["markdown", "mr.header.saveMarkdown"],
          ["print", "mr.header.printDoc"],
        ] as const
      ).map(([format, labelKey]) => ({
        id: `export-${format}`,
        label: t(labelKey),
        icon: format === "print" ? <Printer size={14} /> : <Download size={14} />,
        disabled: exporting,
        onSelect: () => onExport(format),
      }))
    : [];

  const headerItems: ToolbarActionItem[] = [
    ...(embeddedActions ?? []),
    ...(onTriggerRewriteDocument
      ? [
          {
            id: "rewrite-doc",
            label: rewriteDocumentLabel || t("mr.header.aiOrganize"),
            icon: <Wand2 size={14} />,
            display: "pill" as const,
            priority: 12,
            menuOnly: mode !== "preview",
            active: rewriteDocumentActive,
            onSelect: onTriggerRewriteDocument,
          },
        ]
      : []),
    ...(dictation?.available && dictation.phase === "idle" && onToggleDictation && mode !== "preview"
      ? [
          {
            id: "doc-dictation",
            label: t("mr.dictation.voiceTranscribe"),
            icon: <Mic size={14} />,
            display: "pill" as const,
            priority: 14,
            onSelect: onToggleDictation,
          },
        ]
      : []),
    ...(mode === "preview" &&
    hasLinkedAudio &&
    (!dictation || dictation.phase === "idle") &&
    onToggleAudioCard
      ? [
          {
            id: "doc-audio-card",
            label: t("mr.dictation.audioCardBtn"),
            title: t("mr.dictation.play"),
            icon: <Headphones size={14} />,
            display: "icon" as const,
            priority: 16,
            active: audioCardActive,
            onSelect: onToggleAudioCard,
          },
        ]
      : []),
    ...(hasLinkedAudio && (!dictation || dictation.phase === "idle") && onIngestToLoomi
      ? [
          {
            id: "doc-ingest-loomi",
            label: ingestingToLoomi ? t("mr.dictation.ingestingToLoomi") : t("mr.dictation.ingestToLoomi"),
            icon: ingestingToLoomi ? (
              <Loader2 size={14} className="vl-speech-spin" />
            ) : (
              <Sparkles size={14} />
            ),
            display: "pill" as const,
            priority: 14,
            menuOnly: mode !== "preview",
            disabled: ingestingToLoomi,
            onSelect: onIngestToLoomi,
          },
        ]
      : []),
    ...(onTriggerAskHere
      ? [
          {
            id: "ask-here",
            label: t("mr.header.askHere"),
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 15,
            menuOnly: mode !== "preview",
            onSelect: onTriggerAskHere,
          },
        ]
      : []),
    ...(isMarkdown
      ? [
          {
            id: "outline",
            label: t("mr.header.outline"),
            icon: <ListTree size={15} />,
            display: "icon" as const,
            priority: 20,
            menuOnly: mode !== "preview",
            active: showOutline,
            activeHint: t("mr.header.outlineOpen"),
            onSelect: onToggleOutline,
          },
        ]
      : []),
    ...(isMarkdown && mode !== "rich" && mode !== "preview"
      ? [
          {
            id: "mode-rich",
            label: t("mr.header.modeRich"),
            icon: <Edit3 size={14} />,
            menuOnly: true,
            disabled: recoveryPending,
            onSelect: () => onSetMode("rich"),
          },
        ]
      : []),
    ...(mode !== "edit"
      ? [
          {
            id: "mode-source",
            label: t("mr.header.modeSource"),
            icon: <Code2 size={14} />,
            menuOnly: true,
            disabled: recoveryPending,
            onSelect: () => onSetMode("edit"),
          },
        ]
      : []),
    ...(isMarkdown && mode !== "split"
      ? [
          {
            id: "mode-split",
            label: t("mr.header.modeSplit"),
            icon: <Columns2 size={14} />,
            menuOnly: true,
            disabled: recoveryPending,
            onSelect: () => onSetMode("split"),
          },
        ]
      : []),
    {
      id: "find",
      label: t("mr.header.findReplace"),
      icon: <Search size={14} />,
      menuOnly: true,
      disabled: recoveryPending,
      active: showFind,
      activeHint: t("mr.header.findOpen"),
      onSelect: onToggleFind,
    },
    ...(isMarkdown
      ? [
          {
            id: "revision",
            label: revisionActive ? t("mr.header.manageRevision") : t("mr.header.startRevision"),
            icon: <FileDiff size={14} />,
            menuOnly: true,
            disabled: recoveryPending,
            active: revisionActive,
            activeHint: t("mr.header.revisionActive"),
            onSelect: onToggleRevisionMode,
          },
        ]
      : []),
    {
      id: "copy-all",
      label: copiedAll ? t("mr.header.copiedAll") : t("mr.header.copyAll"),
      icon: copiedAll ? <Check size={14} /> : <Copy size={14} />,
      menuOnly: true,
      dividerBefore: true,
      onSelect: onCopyMarkdown,
    },
    ...(!embeddedActions && exportSubmenu.length > 0
      ? [
          {
            id: "export",
            label: t("mr.header.exportPrint"),
            icon: <Download size={14} />,
            menuOnly: true,
            submenu: exportSubmenu,
          },
        ]
      : []),
  ];

  const primaryButton = (
    <>
      {mode === "preview" ? (
        <button
          type="button"
          className={`vl-capsule-pill ${effectiveAiStatus?.phase === "ready" || revisionActive ? "vl-capsule-neutral" : "vl-capsule-primary"}`}
          disabled={recoveryPending}
          title={t("mr.common.edit")}
          onClick={() => onSetMode(isMarkdown ? "rich" : "edit")}
        >
          <Edit3 size={14} />
          <span>{t("mr.common.edit")}</span>
        </button>
      ) : (
        <button
          type="button"
          className="vl-capsule-pill vl-capsule-neutral"
          title={manualSave ? t("mr.header.previewChanges") : t("mr.header.doneAutoSaved")}
          onClick={() => {
            if (dictation && (dictation.phase === "recording" || dictation.phase === "paused")) {
              void dictation.stop();
            } else if (dictation && dictation.phase === "starting") {
              void dictation.cancel();
            }
            if (dirty && !manualSave) onSave();
            onSetMode("preview");
          }}
        >
          <Check size={14} />
          <span>
            {saving ? t("mr.common.saving") : manualSave ? t("mr.common.preview") : t("mr.common.done")}
          </span>
        </button>
      )}
    </>
  );

  return (
    <header className="editor-header" role="toolbar" aria-label={t("mr.header.ariaToolbar")}>
      <div className="editor-header-start">
        {headerStart ?? (
          <>
            {mode !== "preview" ? (
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                title={t("mr.header.backToPreview")}
                aria-label={t("mr.header.backToPreview")}
                onClick={() => onSetMode("preview")}
              >
                <ArrowLeft size={15} />
              </button>
            ) : onBack ? (
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                title={backLabel}
                aria-label={backLabel}
                onClick={onBack}
              >
                <ArrowLeft size={15} />
              </button>
            ) : null}
            <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={documentTitle}>
              <FileText size={14} />
              <strong>{documentTitle}</strong>
              {documentBadge && <span className="mde-identity-badge">{documentBadge}</span>}
            </span>
            {mode === "preview" && (
              <span className="vl-right-header-meta">
                <FileText size={13} />
                <span>{documentBadge || (isMarkdown ? "Markdown" : t("common.preview"))}</span>
              </span>
            )}
          </>
        )}
      </div>
      {isRichMode && <div className="editor-rich-seat" ref={setToolbarHost} />}
      {isSourceEditing && (
        <EditorToolStrip label={t("mr.header.moreSourceFormat")} priority={SOURCE_TOOL_PRIORITY}>
          <button
            type="button"
            data-tool-id="undo"
            className="mde-fmt-btn"
            disabled={!canUndo}
            title={t("mr.format.undoShortcut")}
            aria-label={t("mr.format.undoShortcut")}
            onClick={onUndo}
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            data-tool-id="redo"
            className="mde-fmt-btn"
            disabled={!canRedo}
            title={t("mr.format.redoShortcut")}
            aria-label={t("mr.format.redoShortcut")}
            onClick={onRedo}
          >
            <Redo2 size={13} />
          </button>

          {isMarkdown && (
            <>
              <span className="mde-fmt-sep" />
              <button
                type="button"
                data-tool-id="h1"
                className="mde-fmt-btn"
                title={t("mr.block.heading1")}
                aria-label={t("mr.block.heading1")}
                onClick={() => onApplyLinePrefix("# ")}
              >
                <Heading1 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="h2"
                className="mde-fmt-btn"
                title={t("mr.block.heading2")}
                aria-label={t("mr.block.heading2")}
                onClick={() => onApplyLinePrefix("## ")}
              >
                <Heading2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="h3"
                className="mde-fmt-btn"
                title={t("mr.block.heading3")}
                aria-label={t("mr.block.heading3")}
                onClick={() => onApplyLinePrefix("### ")}
              >
                <Heading3 size={13} />
              </button>

              <span className="mde-fmt-sep" />
              <button
                type="button"
                data-tool-id="bold"
                className="mde-fmt-btn"
                title={t("mr.format.boldSourceShortcut")}
                aria-label={t("mr.format.boldSourceShortcut")}
                onClick={() => onApplyWrap("**", "**", t("mr.source.sampleBold"))}
              >
                <Bold size={13} />
              </button>
              <button
                type="button"
                data-tool-id="italic"
                className="mde-fmt-btn"
                title={t("mr.format.italicShortcut")}
                aria-label={t("mr.format.italicShortcut")}
                onClick={() => onApplyWrap("*", "*", t("mr.source.sampleItalic"))}
              >
                <Italic size={13} />
              </button>
              <button
                type="button"
                data-tool-id="underline"
                className="mde-fmt-btn"
                title={t("mr.format.underlineShortcut")}
                aria-label={t("mr.format.underlineShortcut")}
                onClick={() => onApplyWrap("<u>", "</u>", t("mr.source.sampleUnderline"))}
              >
                <Underline size={13} />
              </button>
              <button
                type="button"
                data-tool-id="strike"
                className="mde-fmt-btn"
                title={t("mr.format.strikethrough")}
                aria-label={t("mr.format.strikethrough")}
                onClick={() => onApplyWrap("~~", "~~", t("mr.source.sampleStrike"))}
              >
                <Strikethrough size={13} />
              </button>
              <button
                type="button"
                data-tool-id="highlight"
                className="mde-fmt-btn"
                title={t("mr.format.highlight")}
                aria-label={t("mr.format.highlight")}
                onClick={() => onApplyWrap("==", "==", t("mr.source.sampleHighlight"))}
              >
                <Highlighter size={13} />
              </button>
              <button
                type="button"
                data-tool-id="code"
                className="mde-fmt-btn"
                title={t("mr.format.inlineCodeShortcut")}
                aria-label={t("mr.format.inlineCodeShortcut")}
                onClick={() => onApplyWrap("`", "`", "code")}
              >
                <Code size={13} />
              </button>

              <span className="mde-fmt-sep" />
              <button
                type="button"
                data-tool-id="align"
                className="mde-fmt-btn"
                title={t("mr.align.centerBlock")}
                aria-label={t("mr.align.centerBlock")}
                onClick={() =>
                  onApplyWrap(
                    '<div style="text-align: center">\n\n',
                    "\n\n</div>",
                    t("mr.source.sampleCentered")
                  )
                }
              >
                <AlignCenter size={13} />
              </button>
              <button
                type="button"
                data-tool-id="list"
                className="mde-fmt-btn"
                title={t("mr.block.bulletList")}
                aria-label={t("mr.block.bulletList")}
                onClick={() => onApplyLinePrefix("- ")}
              >
                <List size={13} />
              </button>
              <button
                type="button"
                data-tool-id="list-ordered"
                className="mde-fmt-btn"
                title={t("mr.block.numberList")}
                aria-label={t("mr.block.numberList")}
                onClick={() => onApplyLinePrefix("1. ")}
              >
                <ListOrdered size={13} />
              </button>
              <button
                type="button"
                data-tool-id="check"
                className="mde-fmt-btn"
                title={t("mr.block.todoList")}
                aria-label={t("mr.block.todoList")}
                onClick={() => onApplyLinePrefix("- [ ] ")}
              >
                <CheckSquare size={13} />
              </button>
              <button
                type="button"
                data-tool-id="quote"
                className="mde-fmt-btn"
                title={t("mr.block.quote")}
                aria-label={t("mr.block.quote")}
                onClick={() => onApplyLinePrefix("> ")}
              >
                <Quote size={13} />
              </button>
              <button
                type="button"
                data-tool-id="codeblock"
                className="mde-fmt-btn"
                title={t("mr.block.codeBlock")}
                aria-label={t("mr.block.codeBlock")}
                onClick={() => onInsertSnippet("```\n\n```\n")}
              >
                <Code2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="table"
                className="mde-fmt-btn"
                title={t("mr.insert.table")}
                aria-label={t("mr.insert.table")}
                onClick={() => onInsertSnippet(t("mr.source.tableSnippet"))}
              >
                <Table2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="link"
                className="mde-fmt-btn"
                title={t("mr.insert.link")}
                aria-label={t("mr.insert.link")}
                onClick={() => onApplyWrap("[", "](https://)", t("mr.source.sampleLinkText"))}
              >
                <Link2 size={13} />
              </button>
              {onOpenAttachmentPicker && (
                <button
                  type="button"
                  data-tool-id="attachment"
                  className="mde-fmt-btn"
                  title={t("mr.insert.attachmentHint")}
                  aria-label={t("mr.insert.attachmentHint")}
                  onClick={onOpenAttachmentPicker}
                >
                  <Paperclip size={13} />
                </button>
              )}
              {onOpenImageUpload && (
                <button
                  type="button"
                  data-tool-id="image"
                  className="mde-fmt-btn"
                  title={t("mr.insert.localImage")}
                  aria-label={t("mr.insert.localImage")}
                  onClick={onOpenImageUpload}
                >
                  <ImagePlus size={13} />
                </button>
              )}
              <button
                type="button"
                data-tool-id="hr"
                className="mde-fmt-btn"
                title={t("mr.block.divider")}
                aria-label={t("mr.block.divider")}
                onClick={() => onInsertSnippet("---\n")}
              >
                <Minus size={13} />
              </button>
            </>
          )}
        </EditorToolStrip>
      )}
      <div className="editor-header-actions">
        {dictation && dictation.phase !== "idle" && <MarkdownDocDictationCapsule dictation={dictation} />}
        {effectiveAiStatus && (
          <DocumentAiStatusCapsule
            status={effectiveAiStatus}
            inToolbar
            next={browsedAi}
            onBrowseChanges={onBrowseAiChanges}
            onOpenReply={onOpenInlineAiReply}
          />
        )}
        <ResponsiveToolbarActions
          items={headerItems}
          primary={primaryButton}
          menuLabel={t("mr.header.moreActions")}
          extraMenuChildren={fileActions}
        />
      </div>
    </header>
  );
}
