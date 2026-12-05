import React from "react";
import { X } from "lucide-react";
import { formatAttachmentKindLabel } from "../../../../shared/src/AttachmentTypes.js";
import type { MindMapDocument, MindMapRef } from "../../../../shared/src/Mindmap.js";
import {
  AttachmentKindIcon,
  WorkspaceAttachmentPicker,
  type PickedAttachmentItem,
} from "../WorkspaceAttachmentPicker.js";
import { getNodeFileRefs, type ModalDialog } from "./MindMapTypes.js";

export interface MindMapModalsProps {
  dialog: ModalDialog;
  dialogValue: string;
  dialogError: string;
  analysisScope: "map" | "branch";
  selectedCount: number;
  editing: boolean;
  doc: MindMapDocument;
  filePath: string;
  projectRoot: string | null;
  hasOpenLocalFile: boolean;
  onSetDialogValue: (v: string) => void;
  onSetAnalysisScope: (scope: "map" | "branch") => void;
  onClose: () => void;
  onToggleNodeFileRef: (nodeId: string, ref: MindMapRef) => void;
  onPickItems: (nodeId: string, items: PickedAttachmentItem[]) => void;
  onSubmitUrl: () => void;
  onOpenSingleRef: (ref: MindMapRef) => void;
  onManageFileRefs: (nodeId: string) => void;
  onSubmitAiPrompt: () => void;
}

export function MindMapModals(props: MindMapModalsProps) {
  const {
    dialog,
    dialogValue,
    dialogError,
    analysisScope,
    selectedCount,
    editing,
    doc,
    filePath,
    projectRoot,
    hasOpenLocalFile,
    onSetDialogValue,
    onSetAnalysisScope,
    onClose,
    onToggleNodeFileRef,
    onPickItems,
    onSubmitUrl,
    onOpenSingleRef,
    onManageFileRefs,
    onSubmitAiPrompt,
  } = props;

  if (!dialog) return null;

  if (dialog.kind === "filePath") {
    const targetNode = doc.nodes[dialog.nodeId];
    const normRoot = projectRoot?.replace(/\/+$/, "") ?? "";
    const mountedItems: PickedAttachmentItem[] = targetNode
      ? getNodeFileRefs(targetNode).map((ref) => ({
          kind: ref.kind === "loom_note" ? "loom_note" : "file",
          label: ref.label,
          target: ref.target,
          isExternal:
            ref.kind === "file" &&
            ref.target.startsWith("/") &&
            (!normRoot || !ref.target.startsWith(`${normRoot}/`)),
        }))
      : [];
    return (
      <WorkspaceAttachmentPicker
        open
        mode="manage"
        title="挂载参考资料 / 附件"
        subtitle="项目内可按分类挑选或搜索；项目外点击右侧直接弹出系统文件浏览器"
        projectRoot={projectRoot}
        excludeFilePath={filePath}
        mountedItems={mountedItems}
        onClose={onClose}
        onToggleItem={(item) =>
          onToggleNodeFileRef(dialog.nodeId, {
            kind: item.kind,
            label: item.label,
            target: item.target,
          })
        }
        onPickItems={(items) => onPickItems(dialog.nodeId, items)}
      />
    );
  }

  return (
    <div className="mm-modal-backdrop" onMouseDown={onClose}>
      <div className="mm-modal-box" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mm-modal-head">
          <strong>
            {dialog.kind === "url"
              ? "插入网页链接"
              : dialog.kind === "fileView"
                ? "节点参考资料"
                : dialog.kind === "keys"
                  ? "思维导图快捷操作"
                  : dialog.kind === "aiRewrite"
                    ? "AI 改写所选节点"
                    : "从导图开始分析"}
          </strong>
          <button type="button" className="icon-btn-sm" title="关闭" aria-label="关闭" onClick={onClose}>
            <X size={13} />
          </button>
        </div>

        <div className="mm-modal-body">
          {dialog.kind === "url" && (
            <>
              <input
                className="text-input mm-modal-input-full"
                placeholder="https://..."
                value={dialogValue}
                autoFocus
                onChange={(e) => onSetDialogValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) onSubmitUrl();
                }}
              />
              {dialogError && <div className="mm-modal-error">{dialogError}</div>}
            </>
          )}

          {dialog.kind === "fileView" && (
            <>
              <div className="mm-ref-view-title">{dialog.nodeName}</div>
              <div className="mm-ref-view-list">
                {dialog.refs.map((ref) => {
                  const kindBadge =
                    ref.kind === "loom_note" ? "脉络" : formatAttachmentKindLabel(ref.target || ref.label);
                  return (
                    <div key={`${ref.kind}:${ref.target}`} className="mm-ref-view-item">
                      <AttachmentKindIcon nameOrPath={ref.target || ref.label} size={15} />
                      <div className="mm-ref-view-meta">
                        <div className="mm-ref-view-name-row">
                          <strong>{ref.label}</strong>
                          <span className="vl-att-kind-tag">{kindBadge}</span>
                        </div>
                        <code>{ref.target}</code>
                      </div>
                      <button
                        type="button"
                        className="btn-ghost mm-tool-btn"
                        onClick={() => onOpenSingleRef(ref)}
                      >
                        {ref.kind === "file" && hasOpenLocalFile ? "打开" : "复制"}
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {dialog.kind === "keys" && (
            <dl className="mm-key-grid">
              {[
                ["双击节点", "编辑节点文字"],
                ["Tab / Enter", "新增子主题 / 同级主题"],
                ["F2 / Delete", "编辑 / 删除所选节点"],
                ["Shift + 单击 / 空白拖动", "多选或框选节点"],
                ["单击 / 双击边线或外框", "选中 / 编辑连线或外框文字"],
                ["选中边线或外框按 Delete", "移除跨节点连线或外框"],
                ["Cmd / Ctrl + Z / Shift+Z", "撤销 / 重做"],
                ["Cmd / Ctrl + S", "保存到本地文件"],
                ["右键拖动 / 滚轮", "平移画布 / 缩放"],
              ].map(([k, v]) => (
                <React.Fragment key={k}>
                  <dt>{v}</dt>
                  <dd>{k}</dd>
                </React.Fragment>
              ))}
            </dl>
          )}

          {dialog.kind === "analysis" && (
            <>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className={analysisScope === "map" ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"}
                  onClick={() => onSetAnalysisScope("map")}
                >
                  整张导图
                </button>
                <button
                  type="button"
                  disabled={selectedCount === 0}
                  className={analysisScope === "branch" ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"}
                  onClick={() => onSetAnalysisScope("branch")}
                >
                  所选分支 ({selectedCount})
                </button>
              </div>
              <textarea
                className="mm-note-textarea"
                rows={4}
                value={dialogValue}
                autoFocus
                onChange={(e) => onSetDialogValue(e.target.value)}
              />
            </>
          )}

          {dialog.kind === "aiRewrite" && (
            <>
              <div style={{ fontSize: 12, color: "var(--vl-muted)" }}>
                所选节点（{dialog.nodeIds.length} 个）：{dialog.excerpt.slice(0, 120)}
              </div>
              <textarea
                className="mm-note-textarea"
                rows={3}
                placeholder="告诉 AI 如何扩展、细化或重构这些节点…"
                value={dialogValue}
                autoFocus
                onChange={(e) => onSetDialogValue(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") onSubmitAiPrompt();
                }}
              />
            </>
          )}
        </div>

        <div className="mm-modal-foot">
          {dialog.kind === "url" && (
            <>
              <button type="button" className="btn-ghost" onClick={onClose}>
                取消
              </button>
              <button type="button" className="btn-primary" onClick={onSubmitUrl}>
                应用
              </button>
            </>
          )}
          {dialog.kind === "fileView" && (
            <>
              {editing && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => onManageFileRefs(dialog.nodeId)}
                >
                  管理资料
                </button>
              )}
              <button type="button" className="btn-primary" onClick={onClose}>
                完成
              </button>
            </>
          )}
          {dialog.kind === "keys" && (
            <button type="button" className="btn-primary" onClick={onClose}>
              完成
            </button>
          )}
          {(dialog.kind === "analysis" || dialog.kind === "aiRewrite") && (
            <>
              <button type="button" className="btn-ghost" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!dialogValue.trim()}
                onClick={onSubmitAiPrompt}
              >
                发送给 AI
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
