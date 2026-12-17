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
  Highlighter,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTree,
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
import type { MarkdownExportFormat } from "./Export.js";
import { SOURCE_TOOL_PRIORITY, type MarkdownEditorMode } from "./MarkdownEditorHelpers.js";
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
  savedTip: boolean;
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
  onTriggerCreateFromDocument?: () => void;
  onTriggerRewriteDocument?: () => void;
  rewriteDocumentLabel?: string;
  rewriteDocumentActive?: boolean;
  onTriggerAskHere?: () => void;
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
  savedTip,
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
  onTriggerCreateFromDocument,
  onTriggerRewriteDocument,
  rewriteDocumentLabel,
  rewriteDocumentActive = false,
  onTriggerAskHere,
  onToggleOutline,
  onToggleFind,
  onToggleRevisionMode,
  onCopyMarkdown,
  onExport,
  onSave,
}: MarkdownEditorHeaderProps) {
  const exportSubmenu: ToolbarActionItem[] = isMarkdown
    ? (
        [
          ["docx", "导出 Word"],
          ["pdf", "导出 PDF"],
          ["html", "导出 HTML"],
          ["markdown", "另存 Markdown"],
          ["print", "打印文档"],
        ] as const
      ).map(([format, label]) => ({
        id: `export-${format}`,
        label,
        icon: format === "print" ? <Printer size={14} /> : <Download size={14} />,
        disabled: exporting,
        onSelect: () => onExport(format),
      }))
    : [];

  const headerItems: ToolbarActionItem[] = [
    ...(embeddedActions ?? []),
    ...(onTriggerCreateFromDocument
      ? [
          {
            id: "create-from-doc",
            label: "以此创作",
            icon: <Wand2 size={14} />,
            display: "pill" as const,
            priority: 10,
            menuOnly: mode !== "preview",
            onSelect: onTriggerCreateFromDocument,
          },
        ]
      : []),
    ...(onTriggerRewriteDocument
      ? [
          {
            id: "rewrite-doc",
            label: rewriteDocumentLabel || "AI 整理",
            icon: <Wand2 size={14} />,
            display: "pill" as const,
            priority: 12,
            menuOnly: mode !== "preview",
            active: rewriteDocumentActive,
            onSelect: onTriggerRewriteDocument,
          },
        ]
      : []),
    ...(onTriggerAskHere
      ? [
          {
            id: "ask-here",
            label: "在此询问",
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
            label: "标题大纲",
            icon: <ListTree size={15} />,
            display: "icon" as const,
            priority: 20,
            menuOnly: mode !== "preview",
            active: showOutline,
            activeHint: "标题大纲已打开",
            onSelect: onToggleOutline,
          },
        ]
      : []),
    ...(isMarkdown && mode !== "rich" && mode !== "preview"
      ? [
          {
            id: "mode-rich",
            label: "可视化编辑",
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
            label: "源码编辑",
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
            label: "分栏预览",
            icon: <Columns2 size={14} />,
            menuOnly: true,
            disabled: recoveryPending,
            onSelect: () => onSetMode("split"),
          },
        ]
      : []),
    {
      id: "find",
      label: "查找与替换",
      icon: <Search size={14} />,
      menuOnly: true,
      disabled: recoveryPending,
      active: showFind,
      activeHint: "查找栏已打开",
      onSelect: onToggleFind,
    },
    ...(isMarkdown
      ? [
          {
            id: "revision",
            label: revisionActive ? "管理修订" : "开启修订",
            icon: <FileDiff size={14} />,
            menuOnly: true,
            disabled: recoveryPending,
            active: revisionActive,
            activeHint: "修订模式已开启",
            onSelect: onToggleRevisionMode,
          },
        ]
      : []),
    {
      id: "copy-all",
      label: copiedAll ? "已复制全文" : "复制全文",
      icon: copiedAll ? <Check size={14} /> : <Copy size={14} />,
      menuOnly: true,
      dividerBefore: true,
      onSelect: onCopyMarkdown,
    },
    ...(!embeddedActions && exportSubmenu.length > 0
      ? [
          {
            id: "export",
            label: "导出与打印",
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
          className="vl-capsule-pill vl-capsule-primary"
          disabled={recoveryPending}
          title="编辑"
          onClick={() => onSetMode(isMarkdown ? "rich" : "edit")}
        >
          <Edit3 size={14} />
          <span>编辑</span>
        </button>
      ) : (
        <button
          type="button"
          className="vl-capsule-pill vl-capsule-neutral"
          title={manualSave ? "预览当前修改" : "完成编辑并返回阅读（内容已自动保存）"}
          onClick={() => {
            if (dirty && !manualSave) onSave();
            onSetMode("preview");
          }}
        >
          <Check size={14} />
          <span>{saving ? "保存中…" : manualSave ? "预览" : "完成"}</span>
        </button>
      )}
    </>
  );

  return (
    <header className="editor-header" aria-label="文档工具栏">
      <div className="editor-header-start">
        {headerStart ?? (
          <>
            {mode !== "preview" ? (
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                title="返回阅读"
                aria-label="返回阅读"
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
          </>
        )}
      </div>
      {isRichMode && <div className="editor-rich-seat" ref={setToolbarHost} />}
      {isSourceEditing && (
        <EditorToolStrip label="更多源码格式" priority={SOURCE_TOOL_PRIORITY}>
          <button
            type="button"
            data-tool-id="undo"
            className="mde-fmt-btn"
            disabled={!canUndo}
            title="撤销 (Cmd+Z)"
            onClick={onUndo}
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            data-tool-id="redo"
            className="mde-fmt-btn"
            disabled={!canRedo}
            title="重做 (Cmd+Shift+Z)"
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
                title="一级标题"
                onClick={() => onApplyLinePrefix("# ")}
              >
                <Heading1 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="h2"
                className="mde-fmt-btn"
                title="二级标题"
                onClick={() => onApplyLinePrefix("## ")}
              >
                <Heading2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="h3"
                className="mde-fmt-btn"
                title="三级标题"
                onClick={() => onApplyLinePrefix("### ")}
              >
                <Heading3 size={13} />
              </button>

              <span className="mde-fmt-sep" />
              <button
                type="button"
                data-tool-id="bold"
                className="mde-fmt-btn"
                title="粗体 (Cmd+B)"
                onClick={() => onApplyWrap("**", "**", "加粗文本")}
              >
                <Bold size={13} />
              </button>
              <button
                type="button"
                data-tool-id="italic"
                className="mde-fmt-btn"
                title="斜体 (Cmd+I)"
                onClick={() => onApplyWrap("*", "*", "斜体文本")}
              >
                <Italic size={13} />
              </button>
              <button
                type="button"
                data-tool-id="underline"
                className="mde-fmt-btn"
                title="下划线 (Cmd+U)"
                onClick={() => onApplyWrap("<u>", "</u>", "下划线文本")}
              >
                <Underline size={13} />
              </button>
              <button
                type="button"
                data-tool-id="strike"
                className="mde-fmt-btn"
                title="删除线"
                onClick={() => onApplyWrap("~~", "~~", "删除文本")}
              >
                <Strikethrough size={13} />
              </button>
              <button
                type="button"
                data-tool-id="highlight"
                className="mde-fmt-btn"
                title="文字高亮"
                onClick={() => onApplyWrap("==", "==", "重点高亮")}
              >
                <Highlighter size={13} />
              </button>
              <button
                type="button"
                data-tool-id="code"
                className="mde-fmt-btn"
                title="行内代码 (Cmd+E)"
                onClick={() => onApplyWrap("`", "`", "code")}
              >
                <Code size={13} />
              </button>

              <span className="mde-fmt-sep" />
              <button
                type="button"
                data-tool-id="align"
                className="mde-fmt-btn"
                title="居中对齐块"
                onClick={() => onApplyWrap('<div style="text-align: center">\n\n', "\n\n</div>", "居中内容")}
              >
                <AlignCenter size={13} />
              </button>
              <button
                type="button"
                data-tool-id="list"
                className="mde-fmt-btn"
                title="无序列表"
                onClick={() => onApplyLinePrefix("- ")}
              >
                <List size={13} />
              </button>
              <button
                type="button"
                data-tool-id="list-ordered"
                className="mde-fmt-btn"
                title="有序列表"
                onClick={() => onApplyLinePrefix("1. ")}
              >
                <ListOrdered size={13} />
              </button>
              <button
                type="button"
                data-tool-id="check"
                className="mde-fmt-btn"
                title="待办清单"
                onClick={() => onApplyLinePrefix("- [ ] ")}
              >
                <CheckSquare size={13} />
              </button>
              <button
                type="button"
                data-tool-id="quote"
                className="mde-fmt-btn"
                title="引用"
                onClick={() => onApplyLinePrefix("> ")}
              >
                <Quote size={13} />
              </button>
              <button
                type="button"
                data-tool-id="codeblock"
                className="mde-fmt-btn"
                title="代码块"
                onClick={() => onInsertSnippet("```\n\n```\n")}
              >
                <Code2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="table"
                className="mde-fmt-btn"
                title="插入表格"
                onClick={() =>
                  onInsertSnippet("| 列 1 | 列 2 | 列 3 |\n| :--- | :--- | :--- |\n| 内容 | 内容 | 内容 |\n")
                }
              >
                <Table2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="link"
                className="mde-fmt-btn"
                title="插入链接"
                onClick={() => onApplyWrap("[", "](https://)", "链接文字")}
              >
                <Link2 size={13} />
              </button>
              {onOpenAttachmentPicker && (
                <button
                  type="button"
                  data-tool-id="attachment"
                  className="mde-fmt-btn"
                  title="插入附件 / 参考文件（项目内分类搜索或系统文件浏览）"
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
                  title="插入本地图片"
                  onClick={onOpenImageUpload}
                >
                  <ImagePlus size={13} />
                </button>
              )}
              <button
                type="button"
                data-tool-id="hr"
                className="mde-fmt-btn"
                title="分隔线"
                onClick={() => onInsertSnippet("---\n")}
              >
                <Minus size={13} />
              </button>
            </>
          )}
        </EditorToolStrip>
      )}
      <div className="editor-header-actions">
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
          menuLabel="更多文档操作"
          extraMenuChildren={fileActions}
        />
      </div>
    </header>
  );
}
