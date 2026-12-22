import { buildBatchOfficePrompt } from "../../../shared/src/OfficeBatchPrompts.js";
import { useLayoutEffect, useRef } from "react";
import type { FileEntry, PromptAttachment } from "../../../shared/src/Types.js";
import { extractLowerExt } from "../../../shared/src/AttachmentTypes.js";

export interface ProjectPathChange {
  root: string;
  from: string;
  to: string;
  directory: boolean;
}

type Listener = (change: ProjectPathChange) => void;
const listeners = new Set<Listener>();

/** Publish only successful filesystem operations, using the actual destination returned by the host. */
export function publishProjectPathChange(change: ProjectPathChange) {
  if (change.from === change.to) return;
  for (const listener of listeners) listener(change);
}

export function useProjectPathChange(listener: Listener) {
  const listenerRef = useRef(listener);
  listenerRef.current = listener;
  useLayoutEffect(() => {
    const stable: Listener = (change) => listenerRef.current(change);
    listeners.add(stable);
    return () => {
      listeners.delete(stable);
    };
  }, []);
}

export function movedPath(path: string, change: ProjectPathChange): string {
  if (path === change.from || (change.directory && path.startsWith(change.from + "/")))
    return change.to + path.slice(change.from.length);
  return path;
}

const prefix = (root: string) => root.replace(/\/+$/, "") + "/";
export function movedRelative(path: string, change: ProjectPathChange) {
  const base = prefix(change.root);
  return movedPath(base + path, change).slice(base.length);
}

export function movedEntry(entry: FileEntry, change: ProjectPathChange): FileEntry {
  const path = movedPath(entry.path, change);
  if (path === entry.path) return entry;
  const name = path.split("/").pop()!;
  return {
    ...entry,
    path,
    name,
    relativePath: path.slice(prefix(change.root).length),
    ext: entry.isDirectory ? "" : extractLowerExt(name),
  };
}

export function movedAttachment(item: PromptAttachment, change: ProjectPathChange) {
  if (!item.path || item.isExternal || (item.kind !== "file" && item.kind !== "image")) return item;
  const path = movedPath(item.path, change);
  if (path === item.path) return item;
  const id = item.id.endsWith(item.path) ? item.id.slice(0, -item.path.length) + path : item.id;
  return {
    ...item,
    id,
    path,
    relativePath: path.slice(prefix(change.root).length),
    name: path.split("/").pop()!,
  };
}

const batchHeaders = new Set(
  (["compare_table", "diff_risk", "summarize_deck", "draft_document"] as const).map(
    (action) => buildBatchOfficePrompt({ action, fileRelativePaths: [] }).split("\n")[0]
  )
);

// Only update generated file citations. Preserve user prose and quoted excerpts verbatim.
export function movedPrompt(text: string, change: ProjectPathChange) {
  let inBatch = false;
  return text
    .split("\n")
    .map((line) => {
      if (inBatch && line.startsWith("- ")) return "- " + movedRelative(line.slice(2), change);
      inBatch = batchHeaders.has(line);
      // i18n-allow-cjk: generated-prompt-prefix-parser
      for (const start of ["请查看项目文件 `", "关于文件 `"]) {
        if (!line.startsWith(start)) continue;
        const end = line.indexOf("`", start.length);
        if (end > 0) return start + movedRelative(line.slice(start.length, end), change) + line.slice(end);
      }
      return line;
    })
    .join("\n");
}
