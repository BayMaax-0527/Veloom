import {
  ArrowLeft,
  Check,
  Code2,
  Copy,
  Download,
  Edit3,
  Eye,
  FileCode2,
  Globe,
  Image as ImageIcon,
  ListTree,
  RefreshCw,
  Search,
  Sparkles,
  WrapText,
} from "lucide-react";
import type React from "react";
import { useT } from "../app/UseLocale.js";
import { exportHtmlDocument, openLocalHtmlInBrowser } from "./CodeFileHtmlActions.js";
import { type DocumentAiStatus, DocumentAiStatusCapsule } from "./DocumentAiStatusCapsule.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

export type CodeFileViewKind = "source" | "preview" | "tree";

export interface CodeFileEditorToolbarProps {
  fileName: string;
  relativePath: string;
  filePath?: string;
  projectRoot?: string;
  langLabel: string;
  viewKind: CodeFileViewKind;
  editing: boolean;
  autoSaving: boolean;
  supportsVisualPreview: boolean;
  isHtml: boolean;
  isJson: boolean;
  wordWrap: boolean;
  copiedAll: boolean;
  resolvedBackLabel: string;
  fileActions?: React.ReactNode;
  effectiveAiStatus: DocumentAiStatus | null;
  onBack?: () => void;
  onFinishEditing: (nextViewKind?: CodeFileViewKind) => Promise<void>;
  onStartEditing: () => void;
  onSwitchToSource: () => void;
  onReloadPreview: () => void;
  onAskHere?: () => void;
  onOpenSearch: () => void;
  onToggleWordWrap: () => void;
  onCopyAll: () => void;
  onBrowseChanges: () => void;
  onOpenInlineAiReply?: () => void;
  getLatestDraft: () => string;
  notifyHtml: (msg: string, tone?: string) => void;
}

export function CodeFileEditorToolbar({
  fileName,
  relativePath,
  filePath,
  projectRoot,
  langLabel,
  viewKind,
  editing,
  autoSaving,
  supportsVisualPreview,
  isHtml,
  isJson,
  wordWrap,
  copiedAll,
  resolvedBackLabel,
  fileActions,
  effectiveAiStatus,
  onBack,
  onFinishEditing,
  onStartEditing,
  onSwitchToSource,
  onReloadPreview,
  onAskHere,
  onOpenSearch,
  onToggleWordWrap,
  onCopyAll,
  onBrowseChanges,
  onOpenInlineAiReply,
  getLatestDraft,
  notifyHtml,
}: CodeFileEditorToolbarProps) {
  const { t } = useT();

  const buildModeItem = (
    id: string,
    altKind: "preview" | "tree",
    altLabel: string,
    altTabLabel: string,
    altIcon: React.ReactNode,
    ariaLabel: string,
    groupKey: string
  ): ToolbarActionItem => ({
    id,
    label: viewKind === altKind ? t("sf.code.viewSource") : altLabel,
    icon: viewKind === altKind ? <Code2 size={14} /> : altIcon,
    priority: 5,
    onSelect: () => {
      if (viewKind === "source") void onFinishEditing(altKind);
      else onSwitchToSource();
    },
    control: (
      <ViewFilterStrip
        ariaLabel={ariaLabel}
        groupKey={groupKey}
        items={[
          {
            id: altKind,
            label: altTabLabel,
            active: viewKind === altKind,
            onSelect: () => void onFinishEditing(altKind),
          },
          {
            id: "source",
            label: t("sf.code.sourceTab"),
            active: viewKind === "source",
            onSelect: onSwitchToSource,
          },
        ]}
      />
    ),
  });

  const headerItems: ToolbarActionItem[] = [
    ...(supportsVisualPreview
      ? [
          buildModeItem(
            "visual-mode",
            "preview",
            t("sf.code.livePreview"),
            t("sf.code.previewTab"),
            <Eye size={14} />,
            t("sf.code.previewOrSourceAria"),
            `code-preview:${relativePath}`
          ),
        ]
      : []),
    ...(isJson
      ? [
          buildModeItem(
            "json-mode",
            "tree",
            t("sf.code.treeView"),
            t("sf.code.treeTab"),
            <ListTree size={14} />,
            t("sf.code.treeOrSourceAria"),
            `json-mode:${relativePath}`
          ),
        ]
      : []),
    ...(isHtml && viewKind === "preview"
      ? [
          {
            id: "reload-preview",
            label: t("sf.code.reloadPreview"),
            icon: <RefreshCw size={13} />,
            priority: 22,
            onSelect: onReloadPreview,
          },
        ]
      : []),
    ...(onAskHere
      ? [
          {
            id: "ask-here",
            label: t("sf.common.askHere"),
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 10,
            onSelect: onAskHere,
          },
        ]
      : []),
    ...(viewKind === "source"
      ? [
          {
            id: "search",
            label: t("sf.code.findReplace"),
            title: t("sf.code.findReplaceTitle"),
            icon: <Search size={13} />,
            priority: 20,
            onSelect: onOpenSearch,
          },
          {
            id: "wrap",
            label: wordWrap ? t("sf.code.disableWordWrap") : t("sf.code.enableWordWrap"),
            icon: <WrapText size={13} />,
            menuOnly: true,
            active: wordWrap,
            onSelect: onToggleWordWrap,
          },
        ]
      : []),
    ...(isHtml
      ? [
          {
            id: "export-html-pdf",
            label: t("ms.app.exportPdf"),
            icon: <Download size={14} />,
            menuOnly: true,
            dividerBefore: true,
            onSelect: () => void exportHtmlDocument(getLatestDraft(), fileName, "pdf", notifyHtml),
          },
          {
            id: "export-html-png",
            label: t("ms.app.exportPng"),
            icon: <ImageIcon size={14} />,
            menuOnly: true,
            onSelect: () => void exportHtmlDocument(getLatestDraft(), fileName, "png", notifyHtml),
          },
          ...(filePath && projectRoot
            ? [
                {
                  id: "open-html-browser",
                  label: t("ms.app.openInBrowser"),
                  icon: <Globe size={14} />,
                  menuOnly: true,
                  onSelect: () => void openLocalHtmlInBrowser(filePath, projectRoot, undefined, notifyHtml),
                },
              ]
            : []),
        ]
      : []),
    {
      id: "copy-all",
      label: copiedAll ? t("sf.code.copiedSource") : t("sf.code.copySource"),
      icon: copiedAll ? <Check size={14} /> : <Copy size={14} />,
      menuOnly: true,
      dividerBefore: true,
      onSelect: onCopyAll,
    },
  ];

  const primaryButton = editing ? (
    <button
      type="button"
      className="vl-capsule-pill vl-capsule-neutral"
      title={t("sf.code.finishEditTitle")}
      onClick={() => void onFinishEditing()}
    >
      <Check size={14} />
      <span>{autoSaving ? t("sf.common.saving") : t("sf.common.done")}</span>
    </button>
  ) : (
    <button
      type="button"
      className={`vl-capsule-pill ${effectiveAiStatus?.phase === "ready" ? "vl-capsule-neutral" : "vl-capsule-primary"}`}
      title={t("sf.code.editSourceTitle")}
      onClick={onStartEditing}
    >
      <Edit3 size={14} />
      <span>{t("sf.common.edit")}</span>
    </button>
  );

  return (
    <header className="editor-header" role="toolbar" aria-label={t("sf.code.toolbarAria")}>
      <div className="editor-header-start">
        {editing ? (
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title={t("sf.code.exitEdit")}
            aria-label={t("sf.code.exitEdit")}
            onClick={() => void onFinishEditing()}
          >
            <ArrowLeft size={15} />
          </button>
        ) : onBack ? (
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title={resolvedBackLabel}
            aria-label={resolvedBackLabel}
            onClick={onBack}
          >
            <ArrowLeft size={15} />
          </button>
        ) : null}
        <span
          className="vl-capsule-pill vl-capsule-identity editor-identity"
          title={filePath || relativePath}
        >
          <FileCode2 size={14} />
          <strong>{fileName}</strong>
        </span>
        <span className="vl-right-header-meta">
          <FileCode2 size={13} />
          <span>{langLabel}</span>
        </span>
      </div>

      <div className="editor-header-actions">
        {effectiveAiStatus && (
          <DocumentAiStatusCapsule
            status={effectiveAiStatus}
            inToolbar
            onBrowseChanges={onBrowseChanges}
            onOpenReply={onOpenInlineAiReply}
          />
        )}
        <ResponsiveToolbarActions
          items={headerItems}
          primary={primaryButton}
          menuLabel={t("sf.code.moreActions")}
          extraMenuChildren={fileActions}
        />
      </div>
    </header>
  );
}

export interface CodeFileStatusBarProps {
  viewKind: CodeFileViewKind;
  isSvg: boolean;
  langLabel: string;
  lineCount: number;
  charCount: number;
  svgZoom: number;
  autoSaving: boolean;
  dirty: boolean;
  editing: boolean;
}

export function CodeFileStatusBar({
  viewKind,
  isSvg,
  langLabel,
  lineCount,
  charCount,
  svgZoom,
  autoSaving,
  dirty,
  editing,
}: CodeFileStatusBarProps) {
  const { t } = useT();
  return (
    <div className="mde-statusbar">
      <span>
        {viewKind === "preview" && isSvg
          ? t("sf.code.statusSummaryZoom", {
              lang: langLabel,
              lines: lineCount,
              chars: charCount,
              zoom: Math.round(svgZoom * 100),
            })
          : t("sf.code.statusSummary", { lang: langLabel, lines: lineCount, chars: charCount })}
      </span>
      <span>
        {autoSaving
          ? t("sf.common.saving")
          : dirty
            ? t("sf.code.pendingAutoSave")
            : editing
              ? t("sf.code.autoSaved")
              : t("sf.common.readOnlyPreview")}
      </span>
    </div>
  );
}
