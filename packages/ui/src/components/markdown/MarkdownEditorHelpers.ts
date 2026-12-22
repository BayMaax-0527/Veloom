import { t } from "@veloom/shared/I18n.js";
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

export const readingPositions = new Map<string, number>();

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
  const normTarget = targetAbsPath.replaceAll("\\", "/");
  const baseDir = documentFilePath
    ? documentFilePath.replaceAll("\\", "/").replace(/\/[^/]+$/, "")
    : projectRoot?.replaceAll("\\", "/").replace(/\/+$/, "") || "";
  if (!baseDir) return normTarget;
  const fromParts = baseDir.split("/").filter(Boolean);
  const toParts = normTarget.split("/").filter(Boolean);
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common += 1;
  }
  const ups = Array.from({ length: fromParts.length - common }, () => "..");
  const rel = [...ups, ...toParts.slice(common)].join("/");
  const prefixed = rel.startsWith(".") ? rel : `./${rel}`;
  return prefixed.replace(/ /g, "%20");
}

export function formatPickedAttachmentsAsMarkdown(
  items: PickedAttachmentItem[],
  documentFilePath?: string,
  projectRoot?: string
): string {
  const normRoot = projectRoot?.replaceAll("\\", "/").replace(/\/+$/, "") || "";
  const formatted = items.map((item) => {
    const safeLabel = item.label.replace(/[[\]]/g, "");
    if (!item.isExternal && (item.absPath || (normRoot && !item.target.startsWith("/")))) {
      const absTarget = item.absPath || `${normRoot}/${item.target.replace(/^\.\//, "")}`;
      const href = computeRelativeMarkdownHref(absTarget, documentFilePath, projectRoot);
      if (item.isImage) {
        const alt = safeLabel.replace(/\.[^.]+$/, "");
        return `![${alt}](${href})`;
      }
      return `[${safeLabel}](${href})`;
    }
    const rawAbs = item.absPath || item.target;
    const encoded = encodeURI(rawAbs.replaceAll("\\", "/"));
    const fileUrl = encoded.startsWith("file://") ? encoded : `file://${encoded}`;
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
  try {
    await window.veloom.loom2.createManualTodo({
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
  try {
    const res = await window.veloom.quickInbox.submit({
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
