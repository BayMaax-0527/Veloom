import React from "react";
import { GitFork, Pencil, Trash2 } from "lucide-react";
import { MINDMAP_LAYOUTS, type MindMapDocument } from "../../../../shared/src/Mindmap.js";
import { getNodeFileRefs, type InteractionMode, type RelationSelection } from "./MindMapTypes.js";

export function MindMapRecoveryAndModeBanners({
  hasRecoveryCandidate,
  recoveryError,
  mode,
  selectedCount,
  onRestoreRecovery,
  onForgetRecovery,
  onAddFrameForSelected,
  onCancelMode,
}: {
  hasRecoveryCandidate: boolean;
  recoveryError: boolean;
  mode: InteractionMode;
  selectedCount: number;
  onRestoreRecovery: () => void;
  onForgetRecovery: () => void;
  onAddFrameForSelected: () => void;
  onCancelMode: () => void;
}) {
  return (
    <>
      {hasRecoveryCandidate && (
        <div className="vl-draft-recovery-banner">
          <span>检测到上次未保存的脑图草稿</span>
          <button type="button" className="btn-primary mm-tool-btn" onClick={onRestoreRecovery}>
            恢复草稿
          </button>
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onForgetRecovery}>
            忽略
          </button>
        </div>
      )}
      {recoveryError && (
        <div role="alert" className="disk-conflict-banner">
          本地草稿空间不足，请保存脑图以保留修改。
        </div>
      )}
      {mode && (
        <div className="mm-mode-banner">
          <span>
            {mode.kind === "link"
              ? "跨节点连线模式：请点选要连接的目标节点"
              : `外框分组模式：点选要放入同一外框的节点（已选 ${selectedCount} 个）`}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            {mode.kind === "frame" && (
              <button
                type="button"
                className="btn-primary mm-tool-btn"
                disabled={selectedCount < 2}
                onClick={onAddFrameForSelected}
              >
                添加外框
              </button>
            )}
            <button type="button" className="btn-ghost mm-tool-btn" onClick={onCancelMode}>
              取消
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function MindMapRelationBanner({
  relation,
  onEditCaption,
  onRemoveRelation,
  onClose,
}: {
  relation: RelationSelection;
  onEditCaption: () => void;
  onRemoveRelation: () => void;
  onClose: () => void;
}) {
  return (
    <div className="mm-mode-banner mm-relation-tools">
      <span>
        已选中
        {relation.kind === "frame"
          ? "外框分组"
          : relation.kind === "link"
            ? "跨节点连接线"
            : "分支连线"}
      </span>
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" className="btn-ghost mm-tool-btn" onClick={onEditCaption}>
          <Pencil size={11} />
          <span>编辑标注</span>
        </button>
        {relation.kind !== "branch" && (
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onRemoveRelation}>
            <Trash2 size={11} />
            <span>删除</span>
          </button>
        )}
        <button type="button" className="btn-ghost mm-tool-btn" onClick={onClose}>
          关闭
        </button>
      </div>
    </div>
  );
}

export function MindMapStatusBar({
  doc,
  notice,
  editing = false,
  dirty = false,
  saving = false,
}: {
  doc: MindMapDocument;
  notice: string | null;
  editing?: boolean;
  dirty?: boolean;
  saving?: boolean;
}) {
  const currentLayoutName = MINDMAP_LAYOUTS.find(([k]) => k === doc.layout)?.[1] ?? "思维导图";
  const allNodesList = Object.values(doc.nodes);
  const nodeCount = allNodesList.length;
  const imageNodeCount = allNodesList.filter((n) => Boolean(n.image)).length;
  const attachedRefCount = allNodesList.reduce((acc, n) => acc + getNodeFileRefs(n).length, 0);
  const statusLabel = saving ? "保存中…" : dirty ? "待自动保存…" : editing ? "已自动保存" : "只读预览";

  return (
    <footer className="mm-statusbar editor-map-status">
      <div className="mm-status-left">
        <GitFork size={12} />
        <span>{currentLayoutName}</span>
        <span>·</span>
        <span>{nodeCount} 个节点</span>
        {doc.links.length > 0 && (
          <>
            <span>·</span>
            <span>{doc.links.length} 条跨连线</span>
          </>
        )}
        {doc.frames.length > 0 && (
          <>
            <span>·</span>
            <span>{doc.frames.length} 个外框</span>
          </>
        )}
        {imageNodeCount > 0 && (
          <>
            <span>·</span>
            <span>{imageNodeCount} 张图片</span>
          </>
        )}
        {attachedRefCount > 0 && (
          <>
            <span>·</span>
            <span>{attachedRefCount} 份参考</span>
          </>
        )}
        {notice && <span className="mm-status-notice">{notice}</span>}
      </div>
      <span className="mm-status-right">{statusLabel}</span>
    </footer>
  );
}
