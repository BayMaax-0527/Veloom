import React from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  CornerDownRight,
  Download,
  GitFork,
  Group,
  Highlighter,
  ImagePlus,
  Keyboard,
  Link2,
  Palette,
  Paperclip,
  Pencil,
  Rainbow,
  Redo2,
  Rows3,
  Save,
  Slash,
  Sparkles,
  Spline,
  Undo2,
  Wand2,
  Waypoints,
} from "lucide-react";
import {
  MINDMAP_LAYOUTS,
  type MindMapDocument,
  type MindMapEdgeStyle,
  type MindMapLayout,
  type MindMapNode,
} from "../../../../shared/src/Mindmap.js";
import { DocumentAiStatusCapsule, type DocumentAiStatus } from "../DocumentAiStatusCapsule.js";
import { EditorToolStrip, ResponsiveToolbarActions, type ToolbarActionItem } from "../EditorTools.js";
import type { MindMapExportFormat } from "./Export.js";
import { MINDMAP_HIGHLIGHTS, MINDMAP_INK_COLORS } from "./Layout.js";
import {
  LAYOUT_ICONS,
  MINDMAP_TOOL_PRIORITY,
  type InteractionMode,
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
  onCreateFromMap?: () => void;
}

export function MindMapToolbar(props: MindMapToolbarProps) {
  const {
    fileName,
    doc,
    editing,
    dirty,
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
    onOpenInlineAiReply,
    onBrowseAiChanges,
    onExitEditMode,
    onEnterEditMode,
    onSaveNow,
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
    onCreateFromMap,
  } = props;

  const CurrentLayoutIcon = LAYOUT_ICONS[doc.layout] ?? GitFork;
  const currentLayoutName = MINDMAP_LAYOUTS.find(([k]) => k === doc.layout)?.[1] ?? "思维导图";

  const exportSubmenu: ToolbarActionItem[] = (["png", "pdf", "html", "markdown"] as const).map((format) => ({
    id: `export-${format}`,
    label: `导出 ${format === "markdown" ? "Markdown" : format.toUpperCase()}`,
    icon: <Download size={14} />,
    disabled: exporting,
    onSelect: () => onExport(format),
  }));

  const headerItems: ToolbarActionItem[] = [
    ...(onCreateFromMap
      ? [
          {
            id: "create-from-map",
            label: "以此创作",
            icon: <Wand2 size={14} />,
            display: "pill" as const,
            priority: 10,
            menuOnly: editing,
            onSelect: onCreateFromMap,
          },
        ]
      : []),
    ...(onAskHere
      ? [
          {
            id: "ask-here",
            label: "在此询问",
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 20,
            menuOnly: editing,
            onSelect: onAskHere,
          },
        ]
      : []),
    {
      id: "export",
      label: "导出",
      icon: <Download size={14} />,
      menuOnly: true,
      submenu: exportSubmenu,
    },
    {
      id: "keys",
      label: "快捷键",
      icon: <Keyboard size={14} />,
      menuOnly: true,
      onSelect: onOpenKeysDialog,
    },
  ];

  const primaryButton = editing ? (
    <button
      type="button"
      className="vl-capsule-pill vl-capsule-primary"
      title="保存 (Cmd+S)"
      disabled={!dirty || saving}
      onClick={onSaveNow}
    >
      <Save size={14} />
      <span>{saving ? "保存中…" : "保存"}</span>
    </button>
  ) : (
    <button
      type="button"
      className="vl-capsule-pill vl-capsule-primary"
      title="编辑"
      disabled={recoveryPending}
      onClick={onEnterEditMode}
    >
      <Pencil size={14} />
      <span>编辑</span>
    </button>
  );

  return (
    <header className="editor-header" aria-label="脑图工具栏">
      <div className="editor-header-start">
        {editing ? (
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="返回阅读"
            aria-label="返回阅读"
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
          {dirty && <span className="dp-dirty-dot" title="有未保存修改">●</span>}
        </span>
      </div>
      {editing && (
        <EditorToolStrip
          className="editor-map-tools"
          label="更多脑图编辑工具"
          priority={MINDMAP_TOOL_PRIORITY}
          labeledThreshold={420}
        >
          <div className="mm-btn-group">
            <button
              type="button"
              data-tool-id="undo"
              className="mm-ico-btn"
              disabled={pastCount === 0}
              title="撤销 (Cmd+Z)"
              onClick={onUndo}
            >
              <Undo2 size={14} />
            </button>
            <button
              type="button"
              data-tool-id="redo"
              className="mm-ico-btn"
              disabled={futureCount === 0}
              title="重做 (Cmd+Shift+Z)"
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
              title="切换思维导图结构（5 种布局）"
              onClick={() => onToggleMenu("layout")}
            >
              <CurrentLayoutIcon size={13} />
              <span>{currentLayoutName}</span>
              <ChevronDown size={12} />
            </button>
            {openMenu === "layout" && (
              <div className="mm-menu-pop">
                {MINDMAP_LAYOUTS.map(([key, label]) => {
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
                      <span>{label}</span>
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
              title="连线形状与彩虹分支配色"
              onClick={() => onToggleMenu("wire")}
            >
              <Spline size={13} />
              <span>连线</span>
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
                  <span>平滑曲线</span>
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
                  <span>直角折线</span>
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
                  <span>彩虹分支</span>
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
              title="添加子主题 (Tab)"
              onClick={() => onAddNode(false)}
            >
              <CornerDownRight size={14} />
            </button>
            <button
              type="button"
              data-tool-id="sibling"
              className="mm-ico-btn"
              disabled={!isSingleSelected || !primaryNode?.parentId}
              title="添加同级主题 (Enter)"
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
                title="节点文字颜色（支持选中局部文字着色）"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onToggleMenu("color")}
              >
                <Palette size={14} />
              </button>
              {openMenu === "color" && (
                <div className="mm-menu-pop">
                  {MINDMAP_INK_COLORS.map(([label, hex]) => (
                    <button
                      key={label}
                      type="button"
                      className="mm-menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        onPaintMarks("color", hex);
                        onCloseMenu();
                      }}
                    >
                      {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
                      <span>{label}</span>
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
                title="节点文字高亮底色"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onToggleMenu("highlight")}
              >
                <Highlighter size={14} />
              </button>
              {openMenu === "highlight" && (
                <div className="mm-menu-pop">
                  {MINDMAP_HIGHLIGHTS.map(([label, hex]) => (
                    <button
                      key={label}
                      type="button"
                      className="mm-menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        onPaintMarks("highlight", hex);
                        onCloseMenu();
                      }}
                    >
                      {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
                      <span>{label}</span>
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
              title="插入网页链接"
              onClick={() => onOpenLinkDialog("url")}
            >
              <Link2 size={14} />
            </button>
            <button
              type="button"
              data-tool-id="filePath"
              className="mm-ico-btn"
              disabled={!isSingleSelected}
              title="挂载附件 / 参考文件"
              onClick={() => onOpenLinkDialog("filePath")}
            >
              <Paperclip size={14} />
            </button>
            <button
              type="button"
              data-tool-id="image"
              className="mm-ico-btn"
              disabled={!isSingleSelected}
              title="插入节点图片（≤ 10 MB，保存至 assets/）"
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
              title="跨节点连接线（点击后选择目标节点）"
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
              title="外框分组（框选或多选 2 个及以上节点）"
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
            onBrowseChanges={onBrowseAiChanges}
            onOpenReply={onOpenInlineAiReply}
          />
        )}
        <ResponsiveToolbarActions
          items={headerItems}
          primary={primaryButton}
          menuLabel="更多脑图操作"
          extraMenuChildren={fileActions}
        />
      </div>
    </header>
  );
}
