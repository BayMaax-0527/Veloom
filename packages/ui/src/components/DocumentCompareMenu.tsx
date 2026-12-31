import type { FileEntry } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { basenameWorkspacePath, isPathWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { FileDiff } from "lucide-react";
import {
  getPendingCompareBase,
  isComparableDocumentExt,
  openDocumentCompare,
  setPendingCompareBase,
} from "./DocumentCompareEvents.js";
import type { FileMenuItem } from "./FileActionMenu.js";

export function buildDocumentCompareMenuItems(
  entry: FileEntry,
  onNotify?: (message: string) => void,
  projectRoot?: string | null
): FileMenuItem[] {
  if (entry.isDirectory || !isComparableDocumentExt(entry.ext || entry.name)) {
    return [];
  }
  const rawPendingBase = getPendingCompareBase();
  const pendingBase =
    rawPendingBase && (!projectRoot || isPathWithinRoot(rawPendingBase, projectRoot)) ? rawPendingBase : null;
  const hasOtherBase = Boolean(pendingBase && !sameWorkspacePath(pendingBase, entry.path));
  if (hasOtherBase && pendingBase) {
    const baseName = basenameWorkspacePath(pendingBase) || pendingBase;
    return [
      null,
      {
        label: t("sf.compare.compareWithBase", { name: baseName }),
        icon: <FileDiff size={14} />,
        run: () => {
          setPendingCompareBase(null);
          openDocumentCompare({ basePath: pendingBase, targetPath: entry.path });
        },
      },
      {
        label: t("sf.compare.setAsBase"),
        icon: <FileDiff size={14} />,
        run: () => {
          setPendingCompareBase(entry.path);
          onNotify?.(t("sf.compare.baseSetToast", { name: entry.name }));
        },
      },
    ];
  }
  return [
    null,
    {
      label: t("sf.compare.setAsBase"),
      icon: <FileDiff size={14} />,
      run: () => {
        setPendingCompareBase(entry.path);
        onNotify?.(t("sf.compare.baseSetToast", { name: entry.name }));
      },
    },
    {
      label: t("sf.compare.compareWithOther"),
      icon: <FileDiff size={14} />,
      run: () => {
        setPendingCompareBase(entry.path);
        openDocumentCompare({ basePath: entry.path });
      },
    },
  ];
}
