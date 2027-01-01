import { t } from "@veloom/shared/I18n.js";
import {
  computeRelativePosixHref,
  dirnameWorkspacePath,
  isAbsoluteWorkspacePath,
  joinWorkspacePath,
  pathToFileUrl,
  stripTrailingSeparators,
} from "@veloom/shared/WorkspacePath.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import { pushFloatingToast } from "../FloatingToast.js";
import type { PickedAttachmentItem } from "../WorkspaceAttachmentPicker.js";

export const SOURCE_TOOL_PRIORITY = [
  "undo",
  "redo",
  "bold",
  "italic",
  "h1",
  "h2",
  "list",
  "link",
  "attachment",
  "code",
  "table",
  "h3",
  "underline",
  "strike",
  "highlight",
  "list-ordered",
  "check",
  "quote",
  "codeblock",
  "image",
  "align",
  "hr",
] as const;

export const MAX_READING_POSITIONS = 200;
export const readingPositions = new Map<string, number>();

export function rememberReadingPosition(
  key: string,
  position: number,
  maxEntries = MAX_READING_POSITIONS
): void {
  readingPositions.delete(key);
  readingPositions.set(key, position);
  while (readingPositions.size > maxEntries) {
    const oldest = readingPositions.keys().next().value;
    if (oldest === undefined) break;
    readingPositions.delete(oldest);
  }
}

export const LARGE_MARKDOWN_FILE_CHARS = 250_000;
export const MAX_UNDO_STACK_ENTRIES = 60;
export const MAX_UNDO_STACK_CHARS = 16_000_000;

export function pushUndoSnapshot(
  stack: string[],
  snapshot: string,
  maxEntries = MAX_UNDO_STACK_ENTRIES,
  maxChars = MAX_UNDO_STACK_CHARS
): string[] {
  if (snapshot.length > maxChars) return [];
  const next = [...stack.slice(-(maxEntries - 1)), snapshot];
  let total = 0;
  for (let i = 0; i < next.length; i += 1) total += next[i]!.length;
  let drop = 0;
  while (total > maxChars && drop < next.length - 1) {
    total -= next[drop]!.length;
    drop += 1;
  }
  return drop > 0 ? next.slice(drop) : next;
}

export function countLinesFast(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

export type MarkdownEditorMode = "preview" | "rich" | "edit" | "split";

export interface HeadingItem {
  level: number;
  text: string;
  line: number;
  offset: number;
}

export function extractHeadings(markdown: string): HeadingItem[] {
  const lines = markdown.split("\n");
  const out: HeadingItem[] = [];
  let inFence = false;
  let offset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (m) {
        const cleanText = m[2]
          .replace(/<[^>]+>/g, "")
          .replace(/[*_~`==]/g, "")
          .trim();
        out.push({
          level: m[1].length,
          text: cleanText || m[2].trim(),
          line: i + 1,
          offset,
        });
      }
    }
    offset += line.length + 1;
  }
  return out;
}

// Textarea selection offsets count a CRLF pair as one character.
export function sourceOffset(source: string, displayOffset: number): number {
  let rawOffset = displayOffset;
  for (let i = 0; i < rawOffset; i++) {
    if (source[i] === "\r" && source[i + 1] === "\n") {
      i++;
      rawOffset++;
    }
  }
  return rawOffset;
}

export function applyTextareaChange(source: string, text: string): string {
  if (!source.includes("\r")) return text;
  const shown = source.replace(/\r\n?/g, "\n");
  if (shown === text) return source;

  // Keep the untouched prefix and suffix byte-for-byte, including mixed line endings.
  let start = 0;
  let oldEnd = shown.length;
  let newEnd = text.length;
  while (start < oldEnd && start < newEnd && shown[start] === text[start]) start++;
  while (oldEnd > start && newEnd > start && shown[oldEnd - 1] === text[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const lineEnd = source.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const inserted = text.slice(start, newEnd).replace(/\n/g, lineEnd);
  return source.slice(0, sourceOffset(source, start)) + inserted + source.slice(sourceOffset(source, oldEnd));
}

export function resolveMode(requested: MarkdownEditorMode, isMarkdown: boolean): MarkdownEditorMode {
  if (!isMarkdown) {
    return requested === "preview" ? "preview" : "edit";
  }
  return requested;
}

export function estimateReadingMinutes(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjk = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const words = (trimmed.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
  return Math.max(1, Math.ceil((cjk + words) / 350));
}

export function computeRelativeMarkdownHref(
  targetAbsPath: string,
  documentFilePath?: string,
  projectRoot?: string
): string {
  const baseDir = documentFilePath
    ? dirnameWorkspacePath(documentFilePath)
    : projectRoot
      ? stripTrailingSeparators(projectRoot)
      : "";
  return computeRelativePosixHref(targetAbsPath, baseDir);
}

export function formatPickedAttachmentsAsMarkdown(
  items: PickedAttachmentItem[],
  documentFilePath?: string,
  projectRoot?: string
): string {
  const formatted = items.map((item) => {
    const safeLabel = item.label.replace(/[[\]]/g, "");
    if (!item.isExternal && (item.absPath || (projectRoot && !isAbsoluteWorkspacePath(item.target)))) {
      const absTarget = item.absPath || joinWorkspacePath(projectRoot!, item.target);
      const href = computeRelativeMarkdownHref(absTarget, documentFilePath, projectRoot);
      if (item.isImage) {
        const alt = safeLabel.replace(/\.[^.]+$/, "");
        return `![${alt}](${href})`;
      }
      return `[${safeLabel}](${href})`;
    }
    const rawAbs = item.absPath || item.target;
    const fileUrl = pathToFileUrl(rawAbs);
    return `[${safeLabel}](${fileUrl})`;
  });

  if (formatted.length === 1) return `${formatted[0]}\n`;
  return `${formatted.map((line) => `- ${line}`).join("\n")}\n`;
}

export async function captureSelectedTextAsTodo(text: string, sourceLabel?: string): Promise<void> {
  const clean = text.trim();
  if (!clean) return;
  const firstLine = clean
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*|^\s*[-*•]\s*|\*\*/g, "").trim())
    .find((line) => line.length > 0);
  const rawTitle = firstLine || sourceLabel || t("mr.capture.defaultTodoTitle");
  const title = rawTitle.length > 48 ? `${rawTitle.slice(0, 47)}…` : rawTitle;
  const notes = sourceLabel
    ? `${t("mr.capture.excerptPrefix", { source: sourceLabel })}\n${clean.slice(0, 1500)}`
    : clean.slice(0, 1500);
  const createManualTodo = tryGetVeloomClient()?.loom2?.createManualTodo;
  if (typeof createManualTodo !== "function") {
    pushFloatingToast(t("mr.capture.saveTodoFailed"), { tone: "error" });
    return;
  }
  try {
    await createManualTodo({
      title,
      domainScope: "work",
      notes,
    });
    window.dispatchEvent(new CustomEvent("veloom:todo-mutated"));
    pushFloatingToast(t("mr.capture.savedAsTodo", { title }), { tone: "success" });
  } catch (err) {
    pushFloatingToast(
      err instanceof Error
        ? t("mr.capture.saveTodoFailedDetail", { message: err.message })
        : t("mr.capture.saveTodoFailed"),
      {
        tone: "error",
      }
    );
  }
}

export async function captureSelectedTextToLoom(text: string, sourceLabel?: string): Promise<void> {
  const clean = text.trim();
  if (!clean) return;
  const payload = sourceLabel
    ? `${t("mr.capture.excerptPrefix", { source: sourceLabel })}\n${clean.slice(0, 4000)}`
    : clean.slice(0, 4000);
  const submitQuickInbox = tryGetVeloomClient()?.quickInbox?.submit;
  if (typeof submitQuickInbox !== "function") {
    pushFloatingToast(t("mr.capture.sendToLoomFailed"), { tone: "error" });
    return;
  }
  try {
    const res = await submitQuickInbox({
      domainScope: "work",
      text: payload,
    });
    if (!res.ok) throw new Error(res.error || t("mr.capture.writeFailed"));
    pushFloatingToast(t("mr.capture.savedToLoom"), { tone: "success" });
  } catch (err) {
    pushFloatingToast(
      err instanceof Error
        ? t("mr.capture.sendToLoomFailedDetail", { message: err.message })
        : t("mr.capture.sendToLoomFailed"),
      {
        tone: "error",
      }
    );
  }
}
