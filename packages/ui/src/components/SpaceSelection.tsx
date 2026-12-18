import * as Dialog from "@radix-ui/react-dialog";
import { classifyAttachmentKind } from "../../../shared/src/AttachmentTypes.js";
import type { FileEntry } from "../../../shared/src/Types.js";
import styles from "./SpaceSelection.module.css";

function documentFile(file: FileEntry) {
  return (
    !file.isDirectory &&
    !["image", "video", "audio", "archive", "other"].includes(classifyAttachmentKind(file.name))
  );
}

export function spaceSelection(entries: FileEntry[], visible: FileEntry[]) {
  const visiblePaths = new Set(visible.map((entry) => entry.path));
  const paths = entries.map((entry) => entry.path);
  const hidden = new Set(paths.filter((path) => !visiblePaths.has(path)));
  const files = entries.filter(documentFile);
  const allVisible = visible.length > 0 && paths.length - hidden.size === visible.length;
  const checked = new Set(paths);
  return {
    entries,
    paths,
    files,
    hidden,
    allVisible,
    toggleVisible: () =>
      allVisible
        ? entries.filter((entry) => hidden.has(entry.path))
        : [...entries, ...visible.filter((entry) => !checked.has(entry.path))],
  };
}

export type SpaceSelection = ReturnType<typeof spaceSelection>;

export function SelectionPreview({ selection }: { selection: SpaceSelection }) {
  const { paths, hidden, files, entries } = selection;
  const skipped = entries.length - files.length;
  return (
    <Dialog.Root>
      <Dialog.Trigger
        className="vl-capsule-pill vl-capsule-neutral"
        disabled={!paths.length}
        title="查看所选项目"
      >
        已选 {paths.length} 项{hidden.size > 0 && `，${hidden.size} 项已隐藏`}
        {skipped > 0 && ` · 文档操作跳过 ${skipped} 项`}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content className="vl-dialog-content">
          <Dialog.Title className="vl-dialog-title">已选 {paths.length} 项</Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            {skipped
              ? `文档操作使用 ${files.length} 份资料，移动和移至废纸篓包含全部所选项目。`
              : "所有批量操作都包含以下项目。"}
          </Dialog.Description>
          <ul className={styles.paths}>
            {entries.map((entry) => (
              <li key={entry.path}>
                {entry.relativePath}
                {hidden.has(entry.path) && "（已隐藏）"}
                {!documentFile(entry) &&
                  (entry.isDirectory ? " · 文件夹不参与文档操作" : " · 文档操作不支持此格式")}
              </li>
            ))}
          </ul>
          <div className="vl-dialog-footer">
            <Dialog.Close className="vl-modal-text-btn">关闭</Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function MovePreview({ paths, root, hidden }: { paths: string[]; root: string; hidden: Set<string> }) {
  return (
    <ul className={styles.paths}>
      {paths.map((path) => (
        <li key={path}>
          {path.slice(root.length).replace(/^\/+/, "")}
          {hidden.has(path) && "（已隐藏）"}
        </li>
      ))}
    </ul>
  );
}
