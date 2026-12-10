import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { ConversationGroup, ProjectRecord, SessionRecord } from "../../../shared/src/Types.js";

export interface ConversationSidebarDialogsProps {
  activeProject: ProjectRecord | null;
  groupModal: { mode: "create" | "edit"; group?: ConversationGroup } | null;
  groupName: string;
  onGroupNameChange: (value: string) => void;
  onCloseGroupModal: () => void;
  onCreateGroup: (name: string) => Promise<void>;
  onRenameGroup: (groupId: string, name: string) => Promise<void>;
  onRemoveGroup: (groupId: string) => Promise<void>;
  renameModal: SessionRecord | null;
  renameValue: string;
  onRenameValueChange: (value: string) => void;
  onCloseRenameModal: () => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
}

export function ConversationSidebarDialogs({
  activeProject,
  groupModal,
  groupName,
  onGroupNameChange,
  onCloseGroupModal,
  onCreateGroup,
  onRenameGroup,
  onRemoveGroup,
  renameModal,
  renameValue,
  onRenameValueChange,
  onCloseRenameModal,
  onRenameSession,
}: ConversationSidebarDialogsProps) {
  function submitGroup() {
    if (!groupModal || !groupName.trim()) return;
    const target = groupModal;
    const nextName = groupName.trim();
    onCloseGroupModal();
    if (target.mode === "edit" && target.group) {
      void onRenameGroup(target.group.id, nextName);
    } else {
      void onCreateGroup(nextName);
    }
  }

  function submitRename() {
    if (!renameModal || !renameValue.trim()) return;
    const id = renameModal.id;
    const nextTitle = renameValue.trim();
    onCloseRenameModal();
    void onRenameSession(id, nextTitle);
  }

  return (
    <>
      <Dialog.Root open={groupModal !== null} onOpenChange={(o) => !o && onCloseGroupModal()}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              {groupModal?.mode === "edit" ? "管理对话分组" : "新建对话分组"}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              当前项目：{activeProject?.name ?? "未选择"}
            </Dialog.Description>
            <input
              className="text-input"
              autoFocus
              placeholder="输入分组名称"
              value={groupName}
              maxLength={60}
              onChange={(e) => onGroupNameChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && groupName.trim() && groupModal) submitGroup();
              }}
            />
            {groupModal?.mode === "edit" && (
              <p className="vl-dialog-hint">删除分组后，组内对话会回到“未分组”，对话内容不会删除。</p>
            )}
            <div className="vl-dialog-footer">
              {groupModal?.mode === "edit" && groupModal.group && (
                <button
                  type="button"
                  className="vl-modal-text-btn is-danger"
                  style={{ marginRight: "auto" }}
                  onClick={() => {
                    const id = groupModal.group!.id;
                    onCloseGroupModal();
                    void onRemoveGroup(id);
                  }}
                >
                  删除分组
                </button>
              )}
              <button type="button" className="vl-modal-text-btn" onClick={onCloseGroupModal}>
                取消
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!groupName.trim()}
                onClick={submitGroup}
              >
                {groupModal?.mode === "edit" ? "保存" : "创建"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={renameModal !== null} onOpenChange={(o) => !o && onCloseRenameModal()}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">重命名对话</Dialog.Title>
            <input
              className="text-input"
              autoFocus
              value={renameValue}
              maxLength={120}
              onChange={(e) => onRenameValueChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && renameValue.trim() && renameModal) submitRename();
              }}
            />
            <div className="vl-dialog-footer">
              <button type="button" className="vl-modal-text-btn" onClick={onCloseRenameModal}>
                取消
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!renameValue.trim()}
                onClick={submitRename}
              >
                保存
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
