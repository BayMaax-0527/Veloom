import * as Dialog from "@radix-ui/react-dialog";
import {
  basenameWorkspacePath,
  isPathEqualOrWithinRoot,
  relativeWorkspacePath,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import { Folder } from "lucide-react";
import type { FileEntry, ProjectRecord } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { MovePreview, type SpaceSelection } from "./SpaceSelection.js";

export interface SpaceDialogsProps {
  active: boolean;
  project: ProjectRecord;
  currentDir: string | null;
  breadcrumbs: Array<{ label: string; path: string }>;
  isInboxTab: boolean;
  projectDirs: string[];
  selection: SpaceSelection;
  statusMessage: string | null;
  moveTargets: string[] | null;
  moveDestination: string;
  moving: boolean;
  createModal: "markdown" | "mindmap" | "folder" | null;
  createName: string;
  renameTarget: FileEntry | null;
  renameValue: string;
  onCloseMoveDialog: () => void;
  onChangeMoveDestination: (dir: string) => void;
  onConfirmMove: () => void;
  onCloseCreateModal: () => void;
  onChangeCreateName: (value: string) => void;
  onSubmitCreate: () => void;
  onCloseRename: () => void;
  onChangeRenameValue: (value: string) => void;
  onSubmitRename: () => void;
}

export function SpaceDialogs({
  active,
  project,
  currentDir,
  breadcrumbs,
  isInboxTab,
  projectDirs,
  selection,
  statusMessage,
  moveTargets,
  moveDestination,
  moving,
  createModal,
  createName,
  renameTarget,
  renameValue,
  onCloseMoveDialog,
  onChangeMoveDestination,
  onConfirmMove,
  onCloseCreateModal,
  onChangeCreateName,
  onSubmitCreate,
  onCloseRename,
  onChangeRenameValue,
  onSubmitRename,
}: SpaceDialogsProps) {
  const { t } = useT();

  const createSavePathLabel =
    isInboxTab && createModal === "folder"
      ? project.name
      : isInboxTab
        ? `${project.name} / ${t("sf.cat.inbox")}`
        : breadcrumbs.map((item) => item.label).join(" / ") || project.name;

  const createSavePathTitle =
    isInboxTab && createModal === "folder" ? project.path : (currentDir ?? project.path);

  return (
    <>
      {/* Move to Directory Dialog */}
      <Dialog.Root
        open={active && moveTargets !== null}
        onOpenChange={(o) => !o && !moving && onCloseMoveDialog()}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              {t("sf.catalog.moveDialogTitle", { count: moveTargets?.length ?? 0 })}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              {t("sf.catalog.moveDialogDesc")}
            </Dialog.Description>
            {moveTargets && <MovePreview paths={moveTargets} root={project.path} hidden={selection.hidden} />}
            <div className="space-move-dir-list">
              {projectDirs.map((dir) => {
                const insideSelection = moveTargets?.some((source) => isPathEqualOrWithinRoot(dir, source));
                const rel = sameWorkspacePath(dir, project.path)
                  ? t("sf.catalog.rootDirOption", { name: project.name })
                  : (relativeWorkspacePath(dir, project.path) ?? basenameWorkspacePath(dir));
                const isSelected = sameWorkspacePath(moveDestination, dir);
                return (
                  <button
                    key={dir}
                    type="button"
                    className={`vl-nav-row ${isSelected ? "active" : ""}`}
                    aria-current={isSelected ? "page" : undefined}
                    disabled={moving || insideSelection}
                    title={insideSelection ? t("sf.catalog.cannotMoveIntoSelf") : undefined}
                    onClick={() => onChangeMoveDestination(dir)}
                  >
                    <Folder size={14} />
                    <span>{rel}</span>
                  </button>
                );
              })}
            </div>
            <div className="vl-dialog-footer">
              <button
                type="button"
                className="vl-modal-text-btn"
                disabled={moving}
                onClick={onCloseMoveDialog}
              >
                {t("sf.common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={moving}
                onClick={onConfirmMove}
              >
                {moving ? t("sf.catalog.moving") : t("sf.catalog.confirmMove")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Create Markdown / MindMap / Folder dialog */}
      <Dialog.Root open={active && createModal !== null} onOpenChange={(o) => !o && onCloseCreateModal()}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            className="vl-dialog-content"
            onEscapeKeyDown={(e) => {
              if (e.isComposing || e.keyCode === 229) e.preventDefault();
            }}
          >
            <Dialog.Title className="vl-dialog-title">
              {createModal === "markdown"
                ? t("sf.common.newMarkdown")
                : createModal === "mindmap"
                  ? t("sf.common.newMindmap")
                  : t("sf.common.newFolder")}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              <span title={createSavePathTitle}>
                {t("sf.catalog.saveLocation", { path: createSavePathLabel })}
              </span>
            </Dialog.Description>
            <input
              className="text-input"
              autoFocus
              placeholder={
                createModal === "markdown"
                  ? t("sf.catalog.createMarkdownPlaceholder")
                  : createModal === "mindmap"
                    ? t("sf.catalog.createMindmapPlaceholder")
                    : t("sf.catalog.createFolderPlaceholder")
              }
              value={createName}
              onChange={(e) => onChangeCreateName(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && createName.trim()) onSubmitCreate();
              }}
            />
            {statusMessage && (
              <div className="error-banner" role="alert">
                {statusMessage}
              </div>
            )}
            <div className="vl-dialog-footer">
              <button type="button" className="vl-modal-text-btn" onClick={onCloseCreateModal}>
                {t("sf.common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!createName.trim()}
                onClick={onSubmitCreate}
              >
                {t("sf.common.create")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Rename dialog */}
      <Dialog.Root open={active && renameTarget !== null} onOpenChange={(o) => !o && onCloseRename()}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            className="vl-dialog-content"
            onEscapeKeyDown={(e) => {
              if (e.isComposing || e.keyCode === 229) e.preventDefault();
            }}
          >
            <Dialog.Title className="vl-dialog-title">{t("sf.common.rename")}</Dialog.Title>
            <input
              className="text-input"
              autoFocus
              value={renameValue}
              onChange={(e) => onChangeRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && renameValue.trim()) onSubmitRename();
              }}
            />
            {statusMessage && (
              <div className="error-banner" role="alert">
                {statusMessage}
              </div>
            )}
            <div className="vl-dialog-footer">
              <button type="button" className="vl-modal-text-btn" onClick={onCloseRename}>
                {t("sf.common.cancel")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={!renameValue.trim()}
                onClick={onSubmitRename}
              >
                {t("sf.common.save")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
