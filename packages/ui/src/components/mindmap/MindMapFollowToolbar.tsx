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
  SendHorizontal,
  Slash,
  Sparkles,
  Trash2,
  Unlink,
  Waypoints,
} from "lucide-react";
import type { MindMapDocument, MindMapNode } from "../../../../shared/src/Mindmap.js";
import { useT } from "../../app/UseLocale.js";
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

  const { t } = useT();
  const isMultiSelected = selected.length > 1;

  const renderColorMenu = () => (
    <div className="mm-menu-pop mm-follow-pop">
      {MINDMAP_INK_COLORS.map(([labelKey, hex]) => (
        <button
          key={labelKey}
          type="button"
          className="mm-menu-item"
          onClick={() => {
            onPaintMarks("color", hex);
            onSetFollowSubmenu(null);
          }}
        >
          {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
          <span>{t(labelKey)}</span>
        </button>
      ))}
    </div>
  );

  const renderHighlightMenu = () => (
    <div className="mm-menu-pop mm-follow-pop">
      {MINDMAP_HIGHLIGHTS.map(([labelKey, hex]) => (
        <button
          key={labelKey}
          type="button"
          className="mm-menu-item"
          onClick={() => {
            onPaintMarks("highlight", hex);
            onSetFollowSubmenu(null);
          }}
        >
          {hex ? <span className="mm-swatch" style={{ background: hex }} /> : <Slash size={12} />}
          <span>{t(labelKey)}</span>
        </button>
      ))}
    </div>
  );

  return (
    <FollowToolbarOverlay geometry={geometry} ids={selected} canvasRef={canvasRef}>
      <button
        type="button"
        className={`mm-follow-btn mm-follow-ai-icon${inlineRewriteActive ? " active" : ""}`}
        title={t("ms.mm.aiRewriteSelected")}
        aria-label={t("ms.mm.aiRewriteSelected")}
        onClick={onToggleInlineRewrite}
      >
        <Sparkles size={14} />
      </button>
      {hasCreateFromMap && (
        <button
          type="button"
          className="mm-follow-btn"
          title={t("ms.mm.createFromSelectionTitle")}
          aria-label={t("ms.mm.createFromMap")}
          onClick={onCreateFromSelection}
        >
          <SendHorizontal size={14} />
        </button>
      )}
      <span className="mm-follow-sep" />

      {isMultiSelected ? (
        <>
          <span className="mm-follow-count">{t("ms.mm.nodeCount", { count: selected.length })}</span>
          <button
            type="button"
            className="mm-follow-btn"
            title={t("ms.mm.addFrameForSelectedTitle")}
            aria-label={t("ms.mm.addFrame")}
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
              title={t("ms.mm.nodeTextColor")}
              aria-label={t("ms.mm.nodeTextColor")}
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
              title={t("ms.mm.nodeTextHighlight")}
              aria-label={t("ms.mm.nodeTextHighlight")}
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
            title={t("ms.mm.deleteSelectedNodes")}
            aria-label={t("ms.mm.deleteSelectedNodes")}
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
            title={t("ms.mm.addChildTitle")}
            aria-label={t("ms.mm.addChild")}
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
            title={t("ms.mm.addSiblingTitle")}
            aria-label={t("ms.mm.addSibling")}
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
              title={t("ms.mm.textColor")}
              aria-label={t("ms.mm.textColor")}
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
              title={t("ms.mm.highlightBg")}
              aria-label={t("ms.mm.highlightBg")}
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
            title={t("ms.mm.insertWebLink")}
            aria-label={t("ms.mm.insertWebLink")}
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
            title={t("ms.mm.attachRefFileTitle")}
            aria-label={t("ms.mm.attachRefFile")}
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
            title={t("ms.mm.insertNodeImage")}
            aria-label={t("ms.mm.insertNodeImage")}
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
            title={t("ms.mm.crossLink")}
            aria-label={t("ms.mm.crossLink")}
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
            title={t("ms.mm.frameGroup")}
            aria-label={t("ms.mm.frameGroup")}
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
              title={t("ms.mm.moreNodeActions")}
              aria-label={t("ms.mm.moreNodeActions")}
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
                  <span>{t("ms.mm.editText")}</span>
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
                  <span>{primaryNode.note ? t("ms.mm.editNote") : t("ms.mm.addNote")}</span>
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
                    <span>{t("ms.mm.removeWebLink")}</span>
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
                    <span>{t("ms.mm.removeNodeImage")}</span>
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
                      <span>{t("ms.mm.deleteNode")}</span>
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
