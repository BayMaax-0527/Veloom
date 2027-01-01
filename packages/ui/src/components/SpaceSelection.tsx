import * as Dialog from "@radix-ui/react-dialog";
import type { FileEntry } from "@veloom/shared";
import { classifyAttachmentKind } from "@veloom/shared/AttachmentTypes.js";
import { isSpaceInboxRootDir } from "@veloom/shared/SpaceInbox.js";
import { relativeWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { useT } from "../app/UseLocale.js";
import styles from "./SpaceSelection.module.css";

function documentFile(file: FileEntry) {
  return (
    !file.isDirectory &&
    !["image", "video", "audio", "archive", "other"].includes(classifyAttachmentKind(file.name))
  );
}

export function spaceSelection(entries: FileEntry[], visible: FileEntry[]) {
  const isProtectedInbox = isSpaceInboxRootDir;
  const selectableVisible = visible.filter((entry) => !isProtectedInbox(entry));
  const safeEntries = entries.filter((entry) => !isProtectedInbox(entry));
  const visiblePaths = new Set(selectableVisible.map((entry) => entry.path));
  const paths = safeEntries.map((entry) => entry.path);
  const hidden = new Set(paths.filter((path) => !visiblePaths.has(path)));
  const files = safeEntries.filter(documentFile);
  const allVisible = selectableVisible.length > 0 && paths.length - hidden.size === selectableVisible.length;
  const checked = new Set(paths);
  return {
    entries: safeEntries,
    paths,
    files,
    hidden,
    allVisible,
    toggleVisible: () =>
      allVisible
        ? safeEntries.filter((entry) => hidden.has(entry.path))
        : [...safeEntries, ...selectableVisible.filter((entry) => !checked.has(entry.path))],
  };
}

export type SpaceSelection = ReturnType<typeof spaceSelection>;

export function SelectionPreview({ selection }: { selection: SpaceSelection }) {
  const { t } = useT();
  const { paths, hidden, files, entries } = selection;
  const skipped = entries.length - files.length;
  return (
    <Dialog.Root>
      <Dialog.Trigger
        className="vl-capsule-pill vl-capsule-neutral"
        disabled={!paths.length}
        title={t("cc.spaceSel.viewTooltip")}
      >
        {t("cc.spaceSel.selectedCount", { count: paths.length })}
        {hidden.size > 0 && t("cc.spaceSel.hiddenSuffix", { count: hidden.size })}
        {skipped > 0 && t("cc.spaceSel.skippedSuffix", { count: skipped })}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content className="vl-dialog-content">
          <Dialog.Title className="vl-dialog-title">
            {t("cc.spaceSel.selectedCount", { count: paths.length })}
          </Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            {skipped ? t("cc.spaceSel.descWithSkipped", { count: files.length }) : t("cc.spaceSel.descAll")}
          </Dialog.Description>
          <ul className={styles.paths}>
            {entries.map((entry) => (
              <li key={entry.path}>
                {entry.relativePath}
                {hidden.has(entry.path) && t("cc.spaceSel.hiddenTag")}
                {!documentFile(entry) &&
                  (entry.isDirectory ? t("cc.spaceSel.dirNotIncluded") : t("cc.spaceSel.formatUnsupported"))}
              </li>
            ))}
          </ul>
          <div className="vl-dialog-footer">
            <Dialog.Close className="vl-modal-text-btn">{t("cc.common.close")}</Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function MovePreview({ paths, root, hidden }: { paths: string[]; root: string; hidden: Set<string> }) {
  const { t } = useT();
  return (
    <ul className={styles.paths}>
      {paths.map((path) => (
        <li key={path}>
          {relativeWorkspacePath(path, root) ?? path}
          {hidden.has(path) && t("cc.spaceSel.hiddenTag")}
        </li>
      ))}
    </ul>
  );
}
