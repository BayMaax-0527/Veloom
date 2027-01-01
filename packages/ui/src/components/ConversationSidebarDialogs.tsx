import * as Dialog from "@radix-ui/react-dialog";
import type { ConversationGroup, ProjectRecord, SessionRecord } from "@veloom/shared";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";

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
  const { t } = useT();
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
          <Dialog.Content
            className="vl-dialog-content"
            onEscapeKeyDown={(e) => {
              if (isImeComposing(e)) e.preventDefault();
            }}
          >
            <Dialog.Title className="vl-dialog-title">
              {groupModal?.mode === "edit" ? t("cm.sidebarDlg.manageGroup") : t("cm.sidebarDlg.newGroup")}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              {t("cm.sidebarDlg.currentProject", {
                name: activeProject?.name ?? t("cm.sidebarDlg.unselected"),
              })}
            </Dialog.Description>
            <input
              className="text-input"
              autoFocus
              placeholder={t("cm.sidebarDlg.groupNamePlaceholder")}
              value={groupName}
              maxLength={60}
              onChange={(e) => onGroupNameChange(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && groupName.trim() && groupModal) submitGroup();
              }}
            />
            {groupModal?.mode === "edit" && (
              <p className="vl-dialog-hint">{t("cm.sidebarDlg.deleteGroupHint")}</p>
            )}
            <div className="vl-dialog-footer">
              {groupModal?.mode === "edit" && groupModal.group && (
                <button
                  type="button"
                  className="vl-modal-text-btn is-danger"
                  style={{ marginRight: "auto" }}
                  onClick={() => {
                    const targetGroup = groupModal.group!;
                    void confirmAction({
                      title: t("sidebar.deleteGroupConfirmTitle", { name: targetGroup.name }),
                      description: t("sidebar.deleteGroupConfirmDesc"),
                      confirmLabel: t("sidebar.deleteGroup"),
                      tone: "danger",
                    }).then((ok) => {
                      if (!ok) return;
                      onCloseGroupModal();
                      void onRemoveGroup(targetGroup.id);
                    });
                  }}
                >
                  {t("sidebar.deleteGroup")}
                </button>
              )}
              <button type="button" className="vl-modal-text-btn" onClick={onCloseGroupModal}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!groupName.trim()}
                onClick={submitGroup}
              >
                {groupModal?.mode === "edit" ? t("common.save") : t("cm.sidebarDlg.create")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={renameModal !== null} onOpenChange={(o) => !o && onCloseRenameModal()}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            className="vl-dialog-content"
            onEscapeKeyDown={(e) => {
              if (isImeComposing(e)) e.preventDefault();
            }}
          >
            <Dialog.Title className="vl-dialog-title">{t("cm.sidebarDlg.renameChat")}</Dialog.Title>
            <input
              className="text-input"
              autoFocus
              value={renameValue}
              maxLength={120}
              onChange={(e) => onRenameValueChange(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && renameValue.trim() && renameModal) submitRename();
              }}
            />
            <div className="vl-dialog-footer">
              <button type="button" className="vl-modal-text-btn" onClick={onCloseRenameModal}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!renameValue.trim()}
                onClick={submitRename}
              >
                {t("common.save")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
