import type { FileEntry } from "@veloom/shared";
import { useEffect, useMemo, useState } from "react";

export const TREE_WINDOW_THRESHOLD = 200;
export const TREE_ROW_HEIGHT_PX = 28;
export const TREE_OVERSCAN_ROWS = 20;

export type FlatTreeRow =
  | { kind: "entry"; key: string; entry: FileEntry; depth: number }
  | { kind: "loading"; key: string; depth: number }
  | { kind: "error"; key: string; depth: number; message: string }
  | { kind: "empty"; key: string; depth: number };

export function flattenVisibleTreeNodes(
  entries: FileEntry[],
  childrenByDir: Record<string, FileEntry[]>,
  expandedDirs: Record<string, boolean>,
  loadingDirs: Record<string, boolean>,
  dirErrors: Record<string, string>,
  depth = 0,
  out: FlatTreeRow[] = []
): FlatTreeRow[] {
  for (const entry of entries) {
    out.push({ kind: "entry", key: entry.path, entry, depth });
    if (entry.isDirectory && expandedDirs[entry.path]) {
      const children = childrenByDir[entry.path] ?? [];
      if (loadingDirs[entry.path] && children.length === 0) {
        out.push({ kind: "loading", key: `${entry.path}::loading`, depth: depth + 1 });
      } else if (dirErrors[entry.path] && children.length === 0) {
        out.push({
          kind: "error",
          key: `${entry.path}::error`,
          depth: depth + 1,
          message: dirErrors[entry.path]!,
        });
      } else if (children.length === 0) {
        out.push({ kind: "empty", key: `${entry.path}::empty`, depth: depth + 1 });
      } else {
        flattenVisibleTreeNodes(
          children,
          childrenByDir,
          expandedDirs,
          loadingDirs,
          dirErrors,
          depth + 1,
          out
        );
      }
    }
  }
  return out;
}

export function computeTreeWindowRange(
  total: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = TREE_ROW_HEIGHT_PX,
  overscan = TREE_OVERSCAN_ROWS
): { start: number; end: number; topSpacer: number; bottomSpacer: number } {
  if (total <= TREE_WINDOW_THRESHOLD || viewportHeight <= 0 || rowHeight <= 0) {
    return { start: 0, end: total, topSpacer: 0, bottomSpacer: 0 };
  }
  const firstVisible = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visibleCount = Math.ceil(viewportHeight / rowHeight);
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(total, firstVisible + visibleCount + overscan);
  return {
    start,
    end,
    topSpacer: start * rowHeight,
    bottomSpacer: Math.max(0, (total - end) * rowHeight),
  };
}

export function useWorkspaceTreeWindow(
  rootEntries: FileEntry[],
  childrenByDir: Record<string, FileEntry[]>,
  expandedDirs: Record<string, boolean>,
  loadingDirs: Record<string, boolean>,
  dirErrors: Record<string, string>
) {
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<{ scrollTop: number; height: number }>({
    scrollTop: 0,
    height: 0,
  });
  useEffect(() => {
    if (!scrollEl || typeof ResizeObserver === "undefined") return;
    const sync = () =>
      setViewport((prev) =>
        prev.height === scrollEl.clientHeight ? prev : { ...prev, height: scrollEl.clientHeight }
      );
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(scrollEl);
    return () => ro.disconnect();
  }, [scrollEl]);
  const flattenedRows = useMemo(
    () => flattenVisibleTreeNodes(rootEntries, childrenByDir, expandedDirs, loadingDirs, dirErrors),
    [rootEntries, childrenByDir, expandedDirs, loadingDirs, dirErrors]
  );
  const treeWindow = useMemo(
    () => computeTreeWindowRange(flattenedRows.length, viewport.scrollTop, viewport.height),
    [flattenedRows.length, viewport.scrollTop, viewport.height]
  );
  const onScrollCapture = (el: HTMLDivElement) =>
    setViewport({ scrollTop: el.scrollTop, height: el.clientHeight });
  return { scrollRef: setScrollEl, flattenedRows, treeWindow, onScrollCapture };
}
