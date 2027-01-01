import {
  MINDMAP_LAYOUTS,
  type MindMapDocument,
  type MindMapEdgeStyle,
  type MindMapLayout,
  type MindMapNode,
} from "@veloom/shared/Mindmap.js";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  CornerDownRight,
  Download,
  Edit3,
  GitFork,
  Group,
  Highlighter,
  ImagePlus,
  Keyboard,
  Link2,
  Palette,
  Paperclip,
  Rainbow,
  Redo2,
  Rows3,
  Slash,
  Sparkles,
  Spline,
  Undo2,
  Waypoints,
} from "lucide-react";
import type React from "react";
import { useT } from "../../app/UseLocale.js";
import { type DocumentAiStatus, DocumentAiStatusCapsule } from "../DocumentAiStatusCapsule.js";
import { EditorToolStrip, ResponsiveToolbarActions, type ToolbarActionItem } from "../EditorTools.js";
import type { MindMapExportFormat } from "./Export.js";
import { MINDMAP_HIGHLIGHTS, MINDMAP_INK_COLORS } from "./Layout.js";
import {
  type InteractionMode,
  LAYOUT_ICONS,
  MINDMAP_LAYOUT_LABEL_KEYS,
  MINDMAP_TOOL_PRIORITY,
} from "./MindMapTypes.js";

export interface MindMapToolbarProps {
  fileName: string;
  doc: MindMapDocument;
  editing: boolean;
  dirty: boolean;
  saving: boolean;
  recoveryPending: boolean;
  pastCount: number;
  futureCount: number;
  selected: string[];
  primaryNode: MindMapNode | null;
  isSingleSelected: boolean;
  mode: InteractionMode;
  openMenu: string | null;
  exporting: boolean;
  fileActions?: React.ReactNode;
  onBack?: () => void;
  backLabel: string;
  effectiveAiStatus: DocumentAiStatus | null;
  aiReviewOpen?: boolean;
  onOpenInlineAiReply?: () => void;
  onBrowseAiChanges: () => void;
  onExitEditMode: () => void;
  onEnterEditMode: () => void;
  onSaveNow: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleMenu: (menu: string) => void;
  onCloseMenu: () => void;
  onChangeLayout: (layout: MindMapLayout) => void;
  onChangeEdgeStyle: (style: MindMapEdgeStyle) => void;
  onToggleRainbow: () => void;
  onAddNode: (asSibling: boolean) => void;
  onPaintMarks: (prop: "color" | "highlight", hex: string) => void;
  onOpenLinkDialog: (kind: "url" | "filePath") => void;
  onPickImageForNode: (nodeId: string) => void;
  onToggleLinkMode: (e: React.MouseEvent, nodeId: string) => void;
  onTriggerFrameMode: () => void;
  onExport: (format: MindMapExportFormat) => void;
  onOpenKeysDialog: () => void;
  onAskHere?: () => void;
}

export function MindMapToolbar(props: MindMapToolbarProps) {
  const {
    fileName,
    doc,
    editing,
    saving,
    recoveryPending,
    pastCount,
    futureCount,
    selected,
    primaryNode,
    isSingleSelected,
    mode,
    openMenu,
    exporting,
    fileActions,
    onBack,
    backLabel,
    effectiveAiStatus,
    aiReviewOpen = false,
    onOpenInlineAiReply,
    onBrowseAiChanges,
    onExitEditMode,
    onEnterEditMode,
    onUndo,
    onRedo,
    onToggleMenu,
    onCloseMenu,
    onChangeLayout,
    onChangeEdgeStyle,
    onToggleRainbow,
    onAddNode,
    onPaintMarks,
    onOpenLinkDialog,
    onPickImageForNode,
    onToggleLinkMode,
    onTriggerFrameMode,
    onExport,
    onOpenKeysDialog,
    onAskHere,
  } = props;

  const { t } = useT();
  const CurrentLayoutIcon = LAYOUT_ICONS[doc.layout] ?? GitFork;
  const currentLayoutName = MINDMAP_LAYOUT_LABEL_KEYS[doc.layout]
    ? t(MINDMAP_LAYOUT_LABEL_KEYS[doc.layout])
    : t("ms.mm.layout.mind");

  const exportSubmenu: ToolbarActionItem[] = (["png", "pdf", "html", "markdown"] as const).map((format) => ({
    id: `export-${format}`,
    label: t("ms.mm.exportFormat", { format: format === "markdown" ? "Markdown" : format.toUpperCase() }),
    icon: <Download size={14} />,
    disabled: exporting,
    onSelect: () => onExport(format),
  }));

  const headerItems: ToolbarActionItem[] = [
    ...(onAskHere
      ? [
          {
            id: "ask-here",
            label: t("ms.chart.askHereBtn"),
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 10,
            menuOnly: editing,
            onSelect: onAskHere,
          },
        ]
      : []),
    {
      id: "export",
      label: t("ms.mm.export"),
      icon: <Download size={14} />,
      menuOnly: true,
      submenu: exportSubmenu,
    },
    {
      id: "keys",
      label: t("ms.mm.shortcuts"),
      icon: <Keyboard size={14} />,
      menuOnly: true,
      onSelect: onOpenKeysDialog,
    },
  ];

  const primaryButton = editing ? (
    <button
      type="button"
      className="vl-capsule-pill vl-capsule-neutral"
      title={t("ms.mm.doneEditingTitle")}
      aria-label={t("ms.mm.doneEditingTitle")}
      onClick={onExitEditMode}
    >
      <Check size={14} />
      <span>{saving ? t("ms.mm.saving") : t("ms.common.done")}</span>
    </button>
  ) : (
    <button
      type="button"
      className={`vl-capsule-pill ${effectiveAiStatus?.phase === "ready" ? "vl-capsule-neutral" : "vl-capsule-primary"}`}
      title={t("ms.common.edit")}
      aria-label={t("ms.common.edit")}
      disabled={recoveryPending}
      onClick={onEnterEditMode}
    >
      <Edit3 size={14} />
      <span>{t("ms.common.edit")}</span>
    </button>
  );

  return (
    <header className="editor-header" role="toolbar" aria-label={t("ms.mm.toolbarAria")}>
      <div className="editor-header-start">
        {editing ? (
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title={t("ms.mm.backToRead")}
            aria-label={t("ms.mm.backToRead")}
            onClick={onExitEditMode}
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
        <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={fileName}>
          <GitFork size={14} />
          <strong>{fileName}</strong>
        </span>
        {!editing && (
          <span className="vl-right-header-meta">
            <GitFork size={13} />
            <span>{t("ms.mm.nodeCount", { count: Object.keys(doc.nodes).length })}</span>
          </span>
        )}
      </div>
      {editing && (
        <EditorToolStrip
          className="editor-map-tools"
          label={t("ms.mm.moreEditTools")}
          priority={MINDMAP_TOOL_PRIORITY}
          labeledThreshold={420}
        >
          <div className="mm-btn-group">
            <button
              type="button"
              data-tool-id="undo"
              className="mm-ico-btn"
              disabled={pastCount === 0}
              title={t("ms.mm.undoTitle")}
              aria-label={t("ms.mm.undoTitle")}
              onClick={onUndo}
            >
              <Undo2 size={14} />
            </button>
            <button
              type="button"
              data-tool-id="redo"
              className="mm-ico-btn"
              disabled={futureCount === 0}
              title={t("ms.mm.redoTitle")}
              aria-label={t("ms.mm.redoTitle")}
              onClick={onRedo}
            >
              <Redo2 size={14} />
            </button>
          </div>

          {/* 5-Layout Switcher Dropdown */}
          <div className="mm-dropdown-wrap" data-tool-id="layout">
            <button
              type="button"
              className={`mm-pill-btn ${openMenu === "layout" ? "open" : ""}`}
              title={t("ms.mm.switchLayoutTitle")}
              aria-label={t("ms.mm.switchLayoutTitle")}
              onClick={() => onToggleMenu("layout")}
            >
              <CurrentLayoutIcon size={13} />
              <span>{currentLayoutName}</span>
              <ChevronDown size={12} />
            </button>
            {openMenu === "layout" && (
              <div className="mm-menu-pop">
                {MINDMAP_LAYOUTS.map(([key]) => {
                  const IconComp = LAYOUT_ICONS[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`mm-menu-item ${doc.layout === key ? "active" : ""}`}
                      onClick={() => {
                        onChangeLayout(key);
                        onCloseMenu();
                      }}
                    >
                      <IconComp size={13} />
                      <span>{t(MINDMAP_LAYOUT_LABEL_KEYS[key])}</span>
                      {doc.layout === key && <Check size={12} className="mm-menu-check" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Wire Style + Rainbow Dropdown */}
          <div className="mm-dropdown-wrap" data-tool-id="wire">
            <button
              type="button"
              className={`mm-pill-btn ${openMenu === "wire" ? "open" : ""}`}
              title={t("ms.mm.wireStyleTitle")}
              aria-label={t("ms.mm.wireStyleTitle")}
              onClick={() => onToggleMenu("wire")}
            >
              <Spline size={13} />
              <span>{t("ms.mm.wire")}</span>
              <ChevronDown size={12} />
            </button>
            {openMenu === "wire" && (
              <div className="mm-menu-pop">
                <button
                  type="button"
                  className={`mm-menu-item ${doc.edgeStyle === "curve" ? "active" : ""}`}
                  onClick={() => {
                    onChangeEdgeStyle("curve");
                    onCloseMenu();
                  }}
                >
                  <Spline size={13} />
                  <span>{t("ms.mm.wireCurve")}</span>
                  {doc.edgeStyle === "curve" && <Check size={12} className="mm-menu-check" />}
                </button>
                <button
                  type="button"
                  className={`mm-menu-item ${doc.edgeStyle === "orthogonal" ? "active" : ""}`}
                  onClick={() => {
                    onChangeEdgeStyle("orthogonal");
                    onCloseMenu();
                  }}
                >
                  <CornerDownRight size={13} />
                  <span>{t("ms.mm.wireOrthogonal")}</span>
                  {doc.edgeStyle === "orthogonal" && <Check size={12} className="mm-menu-check" />}
                </button>
                <div className="mm-menu-sep" />
                <button
                  type="button"
                  className={`mm-menu-item ${doc.rainbow ? "active" : ""}`}
                  onClick={() => {
                    onToggleRainbow();
                    onCloseMenu();
                  }}
                >
                  <Rainbow size={13} />
                  <span>{t("ms.mm.rainbowBranches")}</span>
                  {doc.rainbow && <Check size={12} className="mm-menu-check" />}
                </button>
              </div>
            )}
          </div>

          {/* Add Child / Sibling */}
          <div className="mm-btn-group">
            <button
              type="button"
              data-tool-id="child"
              className="mm-ico-btn"
              disabled={!isSingleSelected}
              title={t("ms.mm.addChildTitle")}
              aria-label={t("ms.mm.addChildTitle")}
              onClick={() => onAddNode(false)}
            >
              <CornerDownRight size={14} />
            </button>
            <button
              type="button"
              data-tool-id="sibling"
              className="mm-ico-btn"
              disabled={!isSingleSelected || !primaryNode?.parentId}
              title={t("ms.mm.addSiblingTitle")}
              aria-label={t("ms.mm.addSiblingTitle")}
              onClick={() => onAddNode(true)}
            >
              <Rows3 size={14} />
            </button>
          </div>

          {/* Color & Highlight */}
          <div className="mm-btn-group">
            <div className="mm-dropdown-wrap" data-tool-id="color">
              <button
                type="button"
                className="mm-ico-btn"
                disabled={selected.length === 0}
                title={t("ms.mm.nodeColorTooltip")}
                aria-label={t("ms.mm.nodeColorTooltip")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onToggleMenu("color")}
              >
                <Palette size={14} />
              </button>
              {openMenu === "color" && (
                <div className="mm-menu-pop">
                  {MINDMAP_INK_COLORS.map(([labelKey, hex]) => (
                    <button
                      key={labelKey}
                      type="button"
                      className="mm-menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        onPaintMarks("color", hex);
                        onCloseMenu();
                      }}
                    >
                      {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
                      <span>{t(labelKey)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="mm-dropdown-wrap" data-tool-id="highlight">
              <button
                type="button"
                className="mm-ico-btn"
                disabled={selected.length === 0}
                title={t("ms.mm.nodeHighlightTooltip")}
                aria-label={t("ms.mm.nodeHighlightTooltip")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onToggleMenu("highlight")}
              >
                <Highlighter size={14} />
              </button>
              {openMenu === "highlight" && (
                <div className="mm-menu-pop">
                  {MINDMAP_HIGHLIGHTS.map(([labelKey, hex]) => (
                    <button
                      key={labelKey}
                      type="button"
                      className="mm-menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        onPaintMarks("highlight", hex);
                        onCloseMenu();
                      }}
                    >
                      {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
                      <span>{t(labelKey)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Attachments + Relations (hidden into follow bar if super narrow) */}
          <div className="mm-btn-group">
            <button
              type="button"
              data-tool-id="url"
              className="mm-ico-btn"
              disabled={!isSingleSelected}
              title={t("ms.mm.insertWebLink")}
              aria-label={t("ms.mm.insertWebLink")}
              onClick={() => onOpenLinkDialog("url")}
            >
              <Link2 size={14} />
            </button>
            <button
              type="button"
              data-tool-id="filePath"
              className="mm-ico-btn"
              disabled={!isSingleSelected}
              title={t("ms.mm.attachRefFileTitle")}
              aria-label={t("ms.mm.attachRefFileTitle")}
              onClick={() => onOpenLinkDialog("filePath")}
            >
              <Paperclip size={14} />
            </button>
            <button
              type="button"
              data-tool-id="image"
              className="mm-ico-btn"
              disabled={!isSingleSelected}
              title={t("ms.mm.insertNodeImageTooltip")}
              aria-label={t("ms.mm.insertNodeImageTooltip")}
              onClick={() => {
                if (primaryNode) onPickImageForNode(primaryNode.id);
              }}
            >
              <ImagePlus size={14} />
            </button>
            <button
              type="button"
              data-tool-id="cross"
              data-active={mode?.kind === "link" || undefined}
              className={`mm-ico-btn ${mode?.kind === "link" ? "active" : ""}`}
              disabled={!isSingleSelected}
              title={t("ms.mm.crossLinkTooltip")}
              aria-label={t("ms.mm.crossLinkTooltip")}
              onClick={(e) => {
                if (primaryNode) onToggleLinkMode(e, primaryNode.id);
              }}
            >
              <Waypoints size={14} />
            </button>
            <button
              type="button"
              data-tool-id="frame"
              data-active={mode?.kind === "frame" || undefined}
              className={`mm-ico-btn ${mode?.kind === "frame" ? "active" : ""}`}
              disabled={selected.length === 0}
              title={t("ms.mm.frameGroupTooltip")}
              aria-label={t("ms.mm.frameGroupTooltip")}
              onClick={onTriggerFrameMode}
            >
              <Group size={14} />
            </button>
          </div>
        </EditorToolStrip>
      )}
      <div className="editor-header-actions">
        {effectiveAiStatus && (
          <DocumentAiStatusCapsule
            status={effectiveAiStatus}
            inToolbar
            expanded={aiReviewOpen}
            onBrowseChanges={onBrowseAiChanges}
            onOpenReply={onOpenInlineAiReply}
          />
        )}
        <ResponsiveToolbarActions
          items={headerItems}
          primary={primaryButton}
          menuLabel={t("ms.mm.moreMapActions")}
          extraMenuChildren={fileActions}
        />
      </div>
    </header>
  );
}
