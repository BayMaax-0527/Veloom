import type React from "react";
import {
  CornerDownRight,
  Ellipsis,
  Group,
  Highlighter,
  ImageOff,
  ImagePlus,
  Link2,
  MessageSquareText,
  Palette,
  Paperclip,
  Pencil,
  Rows3,
  Slash,
  Sparkles,
  Trash2,
  Unlink,
  Wand2,
  Waypoints,
} from "lucide-react";
import type { MindMapDocument, MindMapNode } from "../../../../shared/src/Mindmap.js";
import { MINDMAP_HIGHLIGHTS, MINDMAP_INK_COLORS, type MindMapGeometry } from "./Layout.js";
import { FollowToolbarOverlay } from "./MindMapOverlays.js";
import type { FollowSubmenuKind } from "./MindMapTypes.js";

export interface MindMapFollowToolbarProps {
  doc: MindMapDocument;
  geometry: MindMapGeometry;
  selected: string[];
  primaryNode: MindMapNode | null;
  canvasRef: React.RefObject<HTMLDivElement | null>;
  inlineRewriteActive: boolean;
  followSubmenu: FollowSubmenuKind;
  hasCreateFromMap: boolean;
  onSetFollowSubmenu: React.Dispatch<React.SetStateAction<FollowSubmenuKind>>;
  onToggleInlineRewrite: () => void;
  onCreateFromSelection: () => void;
  onAddFrameForSelected: () => void;
  onPaintMarks: (prop: "color" | "highlight", hex: string) => void;
  onRemoveSelectedNodes: () => void;
  onAddNode: (asSibling: boolean) => void;
  onOpenLinkDialog: (kind: "url" | "filePath") => void;
  onPickImageForNode: (nodeId: string) => void;
  onStartLinkMode: (e: React.MouseEvent, nodeId: string) => void;
  onStartFrameMode: () => void;
  onStartRename: (nodeId: string) => void;
  onOpenNote: (nodeId: string) => void;
  onRemoveUrl: (nodeId: string) => void;
  onRemoveImage: (nodeId: string) => void;
}

export function MindMapFollowToolbar(props: MindMapFollowToolbarProps) {
  const {
    doc,
    geometry,
    selected,
    primaryNode,
    canvasRef,
    inlineRewriteActive,
    followSubmenu,
    hasCreateFromMap,
    onSetFollowSubmenu,
    onToggleInlineRewrite,
    onCreateFromSelection,
    onAddFrameForSelected,
    onPaintMarks,
    onRemoveSelectedNodes,
    onAddNode,
    onOpenLinkDialog,
    onPickImageForNode,
    onStartLinkMode,
    onStartFrameMode,
    onStartRename,
    onOpenNote,
    onRemoveUrl,
    onRemoveImage,
  } = props;

  const isMultiSelected = selected.length > 1;

  const renderColorMenu = () => (
    <div className="mm-menu-pop mm-follow-pop">
      {MINDMAP_INK_COLORS.map(([label, hex]) => (
        <button
          key={label}
          type="button"
          className="mm-menu-item"
          onClick={() => {
            onPaintMarks("color", hex);
            onSetFollowSubmenu(null);
          }}
        >
          {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
          <span>{label}</span>
        </button>
      ))}
    </div>
  );

  const renderHighlightMenu = () => (
    <div className="mm-menu-pop mm-follow-pop">
      {MINDMAP_HIGHLIGHTS.map(([label, hex]) => (
        <button
          key={label}
          type="button"
          className="mm-menu-item"
          onClick={() => {
            onPaintMarks("highlight", hex);
            onSetFollowSubmenu(null);
          }}
        >
          {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
          <span>{label}</span>
        </button>
      ))}
    </div>
  );

  return (
    <FollowToolbarOverlay geometry={geometry} ids={selected} canvasRef={canvasRef}>
      <button
        type="button"
        className={`mm-follow-btn mm-follow-ai-icon${inlineRewriteActive ? " active" : ""}`}
        title="AI 改写所选节点"
        aria-label="AI 改写所选节点"
        onClick={onToggleInlineRewrite}
      >
        <Sparkles size={14} />
      </button>
      {hasCreateFromMap && (
        <button
          type="button"
          className="mm-follow-btn"
          title="以所选分支及其中图片、附件为提示词自由创作（PPT / 文档 / HTML 等）"
          aria-label="以此创作"
          onClick={onCreateFromSelection}
        >
          <Wand2 size={14} />
        </button>
      )}
      <span className="mm-follow-sep" />

      {isMultiSelected ? (
        <>
          <span className="mm-follow-count">{selected.length} 个节点</span>
          <button
            type="button"
            className="mm-follow-btn"
            title="为所选节点添加外框"
            aria-label="添加外框"
            onClick={() => {
              onSetFollowSubmenu(null);
              onAddFrameForSelected();
            }}
          >
            <Group size={14} />
          </button>
          <div className="mm-follow-menu-wrap">
            <button
              type="button"
              className={`mm-follow-btn${followSubmenu === "color" ? " active" : ""}`}
              title="节点文字颜色"
              aria-label="节点文字颜色"
              onClick={() => onSetFollowSubmenu((m) => (m === "color" ? null : "color"))}
            >
              <Palette size={14} />
            </button>
            {followSubmenu === "color" && renderColorMenu()}
          </div>
          <div className="mm-follow-menu-wrap">
            <button
              type="button"
              className={`mm-follow-btn${followSubmenu === "highlight" ? " active" : ""}`}
              title="节点文字高亮"
              aria-label="节点文字高亮"
              onClick={() => onSetFollowSubmenu((m) => (m === "highlight" ? null : "highlight"))}
            >
              <Highlighter size={14} />
            </button>
            {followSubmenu === "highlight" && renderHighlightMenu()}
          </div>
          <span className="mm-follow-sep" />
          <button
            type="button"
            className="mm-follow-btn"
            disabled={selected.includes(doc.rootId)}
            title="删除所选节点"
            aria-label="删除所选节点"
            onClick={onRemoveSelectedNodes}
          >
            <Trash2 size={14} />
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="mm-follow-btn"
            title="添加子主题 (Tab)"
            aria-label="添加子主题"
            onClick={() => {
              onSetFollowSubmenu(null);
              onAddNode(false);
            }}
          >
            <CornerDownRight size={14} />
          </button>
          <button
            type="button"
            className="mm-follow-btn"
            disabled={!primaryNode?.parentId}
            title="添加同级主题 (Enter)"
            aria-label="添加同级主题"
            onClick={() => {
              onSetFollowSubmenu(null);
              onAddNode(true);
            }}
          >
            <Rows3 size={14} />
          </button>

          <span className="mm-follow-sep" />

          <div className="mm-follow-menu-wrap">
            <button
              type="button"
              className={`mm-follow-btn${followSubmenu === "color" ? " active" : ""}`}
              title="文字颜色"
              aria-label="文字颜色"
              onClick={() => onSetFollowSubmenu((m) => (m === "color" ? null : "color"))}
            >
              <Palette size={14} />
            </button>
            {followSubmenu === "color" && renderColorMenu()}
          </div>

          <div className="mm-follow-menu-wrap">
            <button
              type="button"
              className={`mm-follow-btn${followSubmenu === "highlight" ? " active" : ""}`}
              title="高亮底色"
              aria-label="高亮底色"
              onClick={() => onSetFollowSubmenu((m) => (m === "highlight" ? null : "highlight"))}
            >
              <Highlighter size={14} />
            </button>
            {followSubmenu === "highlight" && renderHighlightMenu()}
          </div>

          <span className="mm-follow-sep" />

          <button
            type="button"
            className="mm-follow-btn"
            title="插入网页链接"
            aria-label="插入网页链接"
            onClick={() => {
              onSetFollowSubmenu(null);
              onOpenLinkDialog("url");
            }}
          >
            <Link2 size={14} />
          </button>
          <button
            type="button"
            className="mm-follow-btn"
            title="挂载附件 / 参考文件"
            aria-label="挂载附件"
            onClick={() => {
              onSetFollowSubmenu(null);
              onOpenLinkDialog("filePath");
            }}
          >
            <Paperclip size={14} />
          </button>
          <button
            type="button"
            className="mm-follow-btn"
            title="插入节点图片"
            aria-label="插入节点图片"
            onClick={() => {
              if (!primaryNode) return;
              onSetFollowSubmenu(null);
              onPickImageForNode(primaryNode.id);
            }}
          >
            <ImagePlus size={14} />
          </button>

          <span className="mm-follow-sep" />

          <button
            type="button"
            className="mm-follow-btn"
            title="跨节点连接线"
            aria-label="跨节点连接线"
            onClick={(e) => {
              if (!primaryNode) return;
              onSetFollowSubmenu(null);
              onStartLinkMode(e, primaryNode.id);
            }}
          >
            <Waypoints size={14} />
          </button>
          <button
            type="button"
            className="mm-follow-btn"
            title="外框分组"
            aria-label="外框分组"
            onClick={() => {
              onSetFollowSubmenu(null);
              onStartFrameMode();
            }}
          >
            <Group size={14} />
          </button>

          <div className="mm-follow-menu-wrap">
            <button
              type="button"
              className={`mm-follow-btn${followSubmenu === "more" ? " active" : ""}`}
              title="更多节点操作"
              aria-label="更多节点操作"
              onClick={() => onSetFollowSubmenu((m) => (m === "more" ? null : "more"))}
            >
              <Ellipsis size={14} />
            </button>
            {followSubmenu === "more" && primaryNode && (
              <div className="mm-menu-pop mm-follow-pop is-align-end">
                <button
                  type="button"
                  className="mm-menu-item"
                  onClick={() => {
                    onSetFollowSubmenu(null);
                    onStartRename(primaryNode.id);
                  }}
                >
                  <Pencil size={13} />
                  <span>编辑文字</span>
                </button>
                <button
                  type="button"
                  className="mm-menu-item"
                  onClick={() => {
                    onSetFollowSubmenu(null);
                    onOpenNote(primaryNode.id);
                  }}
                >
                  <MessageSquareText size={13} />
                  <span>{primaryNode.note ? "编辑批注" : "添加批注"}</span>
                </button>
                {primaryNode.url && (
                  <button
                    type="button"
                    className="mm-menu-item"
                    onClick={() => {
                      onSetFollowSubmenu(null);
                      onRemoveUrl(primaryNode.id);
                    }}
                  >
                    <Unlink size={13} />
                    <span>移除网页链接</span>
                  </button>
                )}
                {primaryNode.image && (
                  <button
                    type="button"
                    className="mm-menu-item"
                    onClick={() => {
                      onSetFollowSubmenu(null);
                      onRemoveImage(primaryNode.id);
                    }}
                  >
                    <ImageOff size={13} />
                    <span>移除节点图片</span>
                  </button>
                )}
                {primaryNode.parentId && (
                  <>
                    <div className="mm-menu-sep" />
                    <button
                      type="button"
                      className="mm-menu-item is-danger"
                      onClick={() => {
                        onSetFollowSubmenu(null);
                        onRemoveSelectedNodes();
                      }}
                    >
                      <Trash2 size={13} />
                      <span>删除节点</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </FollowToolbarOverlay>
  );
}
