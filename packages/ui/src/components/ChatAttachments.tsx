import { t } from "@veloom/shared/I18n.js";
import {
  BarChart3,
  ChevronLeft,
  ChevronRight,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  GitBranch,
  MessageSquare,
  Plug,
  Presentation,
  ScrollText,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../primitives/Dialog.js";
import { matterCaption } from "./CoreOverview.js";
import { AttachmentImageLightbox, ImageAnnotateLightbox } from "./ImageAnnotateLightbox.js";
import {
  applyEditedImageToPromptAttachment,
  disposeImageAnnotateDraft,
  revokeTempAttachmentPathsSafe,
} from "./ImageAnnotateTypes.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { MindMapBranchLabel } from "./mindmap/MindMapBranchSelection.js";
import { ReplicationRole } from "./ReplicationRole.js";
import { getAttachmentDocScope } from "./ScopedPreviewSelection.js";

export { AttachmentImageLightbox };

import type { MessageRecord, PromptAttachment } from "@veloom/shared";
import { isChartFileName, isMindMapFileName } from "@veloom/shared/AttachmentTypes.js";
import { matterAttachmentHandle, matterSelectionKey } from "@veloom/shared/MatterAttachment.js";

const WHEEL_LINE_PX = 16;

function pageBehavior(): ScrollBehavior {
  const matchMedia = (window as { matchMedia?: Window["matchMedia"] }).matchMedia;
  return matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function attachmentExtLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name
    .slice(dot + 1)
    .toUpperCase()
    .slice(0, 8);
}

export function attachmentCategory(att: PromptAttachment): string {
  if (att.kind === "quote") return "conversation";
  if (att.kind === "pasted_text") return "text";
  if (att.kind === "loom_note") return "loom";
  if (att.kind === "rule") return "rule";
  if (att.kind === "conversation") return "conversation";
  if (att.kind === "plugin") return "plugin";
  if (att.isDirectory) return "folder";
  if (att.kind === "image") return "image";
  const lower = att.name.toLowerCase();
  if (isMindMapFileName(att.name)) return "mindmap";
  if (isChartFileName(att.name)) return "chart";
  if (lower.endsWith(".pdf")) return "pdf";
  if (/\.(xlsx?|csv|tsv|numbers)$/.test(lower)) return "sheet";
  if (/\.(docx?|rtf|pages)$/.test(lower)) return "doc";
  if (/\.(pptx?|key)$/.test(lower)) return "slides";
  if (/\.(zip|tar|gz|tgz|rar|7z)$/.test(lower)) return "archive";
  if (/\.(mp3|wav|m4a|ogg|flac|aac)$/.test(lower)) return "audio";
  if (/\.(mp4|mov|webm|mkv|avi)$/.test(lower)) return "video";
  if (/\.(png|jpe?g|webp|gif|svg|bmp|ico|heic)$/.test(lower)) return "image";
  if (
    /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|rb|php|sh|zsh|bash|sql|json|jsonl|yaml|yml|toml|xml|html?|css|scss|graphql)$/.test(
      lower
    )
  ) {
    return "code";
  }
  return "text";
}

export function AttachmentTypeGlyph({
  attachment,
  size = 18,
}: {
  attachment: PromptAttachment;
  size?: number;
}) {
  const cat = attachmentCategory(attachment);
  switch (cat) {
    case "loom":
      return <LoomGraphIcon size={size} />;
    case "rule":
      return <ScrollText size={size} />;
    case "conversation":
      return <MessageSquare size={size} />;
    case "plugin":
      return <Plug size={size} />;
    case "folder":
      return <Folder size={size} />;
    case "mindmap":
      return <GitBranch size={size} />;
    case "chart":
      return <BarChart3 size={size} />;
    case "sheet":
      return <FileSpreadsheet size={size} />;
    case "slides":
      return <Presentation size={size} />;
    case "code":
      return <FileCode2 size={size} />;
    case "archive":
      return <FileArchive size={size} />;
    case "audio":
      return <FileAudio size={size} />;
    case "video":
      return <FileVideo size={size} />;
    case "image":
      return <FileImage size={size} />;
    default:
      return <FileText size={size} />;
  }
}

/** History, search and turn previews share this display-only projection. A past reference
 * never authorizes resolving a title, a path or a source body, even if an old record cached one. */
export function historyLabels(message: MessageRecord): MessageRecord {
  if (!message.attachments?.some((a) => a.kind === "loom_note")) return message;
  const attachments = message.attachments.map((item): PromptAttachment => {
    if (item.kind !== "loom_note") return item;
    const plain = { kind: item.kind, id: item.id, name: t("cm.att.loomMatter") };
    if (typeof item.id === "string" && item.id.startsWith("loom2:doc:")) {
      return {
        ...plain,
        name: item.library?.anchor ? t("cm.att.loomSection") : t("cm.att.loomDoc"),
        // i18n-allow-cjk: backend/UI protocol sentinel on attachment.sourceLabel
        ...(item.sourceLabel === "可能含敏感信息" && { sourceLabel: item.sourceLabel }),
      };
    }
    if (item.brief === undefined) return plain;
    try {
      const pin = matterAttachmentHandle(item).brief;
      if (pin && typeof item.id === "string" && item.id.startsWith("loom2:") && item.id.length > 6) {
        return {
          ...plain,
          name: t("cm.att.briefItemPos", { position: pin.position }),
          // i18n-allow-cjk: backend/UI protocol sentinel on attachment.sourceLabel
          sourceLabel: item.sourceLabel === "简报审核" ? "简报审核" : "可能含敏感信息",
        };
      }
    } catch {
      // Older or damaged handles cannot supply a reliable number or a clearance.
    }
    // i18n-allow-cjk: backend/UI protocol sentinel on attachment.sourceLabel
    return { ...plain, name: t("cm.att.briefItem"), sourceLabel: "可能含敏感信息" };
  });
  return { ...message, attachments };
}

export function attachmentMetaText(att: PromptAttachment): string {
  if (att.kind === "quote") {
    const chars = att.quote?.text.length ?? att.previewText?.length ?? 0;
    return chars > 0 ? t("cm.att.quoteChars", { chars }) : t("cm.att.quote");
  }
  if (att.kind === "schedule_run") return att.sourceLabel || t("cm.att.scheduleOutput");
  if (att.fileIdentity === "missing") return t("cm.att.fileMissing");
  const createSuffix = att.promptIntent === "create" ? t("cm.att.createSuffix") : "";
  if (att.kind === "pasted_text") {
    const chars = att.previewText?.length ?? att.size ?? 0;
    const lines = att.previewText ? att.previewText.split(/\r?\n/).length : 0;
    return lines > 0 ? t("cm.att.pastedCharsLines", { chars, lines }) : t("cm.att.pastedChars", { chars });
  }
  if (att.kind === "loom_note") {
    // i18n-allow-cjk: backend/UI protocol sentinel on attachment.sourceLabel
    if (att.sourceLabel === "可能含敏感信息") return t("cm.common.maybeSensitive");
    if (att.id.startsWith("loom2:doc:")) {
      if (!att.library) return t("cm.att.thisTurnOnly");
      return t(att.library.anchor ? "cm.att.sectionRev" : "cm.att.docRev", {
        revision: att.library.revision,
      });
    }
    return `${att.relativePath ? t("cm.att.loomMatterPath", { path: att.relativePath }) : t("cm.att.loomMatter")}${createSuffix}`;
  }
  if (att.kind === "rule") {
    return `${att.sourceLabel || t("cm.common.rule")}${att.relativePath ? ` · ${att.relativePath}` : ""}`;
  }
  if (att.kind === "conversation") {
    return att.sourceLabel || t("cm.common.chatHistory");
  }
  if (att.kind === "plugin") {
    return att.sourceLabel || t("cm.att.pluginMcp");
  }
  if (att.isDirectory) {
    if (att.relativePath) return t("cm.att.folderPath", { path: att.relativePath });
    return att.isExternal ? t("cm.att.localFolder") : t("cm.att.workspaceFolder");
  }
  if (att.nodeIds && att.nodeIds.length > 0) {
    return `${t("cm.att.mindmapBranch", { count: att.nodeIds.length })}${createSuffix}`;
  }
  const docScope = getAttachmentDocScope(att);
  if (docScope?.label) {
    const ext = attachmentExtLabel(att.name);
    return `${ext ? `${ext} · ${docScope.label}` : docScope.label}${createSuffix}`;
  }
  const cat = attachmentCategory(att);
  if (cat === "mindmap" && att.promptIntent === "create") {
    return t("cm.att.mindmapCreate");
  }
  const ext = attachmentExtLabel(att.name);
  const size = formatAttachmentSize(att.size);
  if (ext && size) return `${ext} · ${size}${createSuffix}`;
  if (size) return `${size}${createSuffix}`;
  if (ext) return `${att.isExternal ? t("cm.att.extLocalFile", { ext }) : ext}${createSuffix}`;
  if (att.isExternal) return `${t("cm.att.localFile")}${createSuffix}`;
  return `${att.relativePath || t("cm.att.spaceFile")}${createSuffix}`;
}

function parseFileUriToLocalPath(rawUri: string): string | null {
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.startsWith("#") || !/^file:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "file:") return null;
    let decoded = decodeURIComponent(parsed.pathname);
    // Normalize Windows drive URI `/C:/...` -> `C:/...`
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded || null;
  } catch {
    return null;
  }
}

export function isOsPathDropTransfer(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types ?? []);
  if (types.includes("Files")) return true;
  if (dt.items && Array.from(dt.items).some((item) => item.kind === "file")) return true;
  return false;
}

export function extractDroppedPayload(dt: DataTransfer | null | undefined): {
  files: File[];
  extraPaths: string[];
} {
  if (!dt) return { files: [], extraPaths: [] };
  const files: File[] = Array.from(dt.files ?? []);
  if (files.length === 0 && dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i += 1) {
      const item = dt.items[i];
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  const pathSet = new Set<string>();
  const uriList = dt.getData("text/uri-list");
  if (uriList) {
    for (const line of uriList.split(/\r?\n/)) {
      const p = parseFileUriToLocalPath(line);
      if (p) pathSet.add(p);
    }
  }
  if (files.length === 0 && pathSet.size === 0) {
    const plain = dt.getData("text/plain");
    if (plain) {
      for (const line of plain.split(/\r?\n/)) {
        const p = parseFileUriToLocalPath(line);
        if (p) pathSet.add(p);
      }
    }
  }
  return { files, extraPaths: Array.from(pathSet) };
}

/**
 * Install DSH-style document-level file & folder drag-and-drop listeners.
 * Only activates for OS file/folder drags (`Files` or `text/uri-list` in DataTransfer.types),
 * keeping internal drags (like sidebar session reordering) completely untouched.
 */
export function installDocumentDropEvents(params: {
  enabled: boolean;
  canAcceptDrop: boolean;
  onDropFiles: (files: File[], extraPaths: string[]) => void;
  setDragActive: (active: boolean) => void;
}): () => void {
  const { enabled, canAcceptDrop, onDropFiles, setDragActive } = params;
  if (!enabled) {
    setDragActive(false);
    return () => {};
  }

  let dragDepth = 0;

  const isOsFileTransfer = (event: globalThis.DragEvent): DataTransfer | null => {
    const dt = event.dataTransfer;
    if (!isOsPathDropTransfer(dt)) return null;
    return dt ?? null;
  };

  const reset = () => {
    dragDepth = 0;
    setDragActive(false);
  };

  const onDragEnter = (event: globalThis.DragEvent) => {
    const dt = isOsFileTransfer(event);
    if (!dt) return;
    event.preventDefault();
    dragDepth += 1;
    setDragActive(true);
  };

  const onDragOver = (event: globalThis.DragEvent) => {
    const dt = isOsFileTransfer(event);
    if (!dt) return;
    event.preventDefault();
    dt.dropEffect = canAcceptDrop ? "copy" : "none";
  };

  const onDragLeave = (event: globalThis.DragEvent) => {
    if (!isOsFileTransfer(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragActive(false);
    const leftViewport =
      event.clientX <= 0 ||
      event.clientY <= 0 ||
      event.clientX >= window.innerWidth ||
      event.clientY >= window.innerHeight;
    if ((event.target === document.documentElement || event.target === document.body) && leftViewport) {
      reset();
    }
  };

  const onDrop = (event: globalThis.DragEvent) => {
    const dt = isOsFileTransfer(event);
    if (!dt) return;
    event.preventDefault();
    reset();
    if (!canAcceptDrop) return;
    const { files, extraPaths } = extractDroppedPayload(dt);
    if (files.length > 0 || extraPaths.length > 0) {
      onDropFiles(files, extraPaths);
    }
  };

  document.addEventListener("dragenter", onDragEnter);
  document.addEventListener("dragover", onDragOver);
  document.addEventListener("dragleave", onDragLeave);
  document.addEventListener("drop", onDrop);
  window.addEventListener("dragend", reset);
  window.addEventListener("blur", reset);

  return () => {
    document.removeEventListener("dragenter", onDragEnter);
    document.removeEventListener("dragover", onDragOver);
    document.removeEventListener("dragleave", onDragLeave);
    document.removeEventListener("drop", onDrop);
    window.removeEventListener("dragend", reset);
    window.removeEventListener("blur", reset);
    reset();
  };
}

/** DSH full-viewport drop mask (body portal, pointer-events: none). */
export function ChatDropOverlay({
  disabled,
  title,
  desc,
}: {
  disabled: boolean;
  title: string;
  desc?: string;
}) {
  return createPortal(
    <div
      className="vl-drop-mask"
      role="status"
      aria-live="polite"
      data-disabled={disabled ? "true" : "false"}
    >
      <div className="vl-drop-wrap">
        <div className="vl-drop-illustration" aria-hidden="true">
          {disabled ? <UploadDisabledIllustration /> : <UploadIllustration />}
        </div>
        <div className="vl-drop-title">{title}</div>
        {!disabled && desc && <div className="vl-drop-desc">{desc}</div>}
      </div>
    </div>,
    document.body
  );
}

/** DSH tilted photo-and-note cards upload illustration. */
function UploadIllustration() {
  return (
    <svg width="115" height="84" viewBox="0 0 115 84" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g clipPath="url(#vlDropOverlayClip)">
        <rect
          y="17.0742"
          width="44.1832"
          height="43.6431"
          rx="12"
          transform="rotate(-22.7338 0 17.0742)"
          fill="#9CE5ED"
        />
        <rect
          x="73.4043"
          y="8.54297"
          width="43.7267"
          height="50.5284"
          rx="8"
          transform="rotate(17.403 73.4043 8.54297)"
          fill="#679EFE"
        />
        <path
          d="M30.4917 28.1369L40.8865 33.4564L37.2232 34.9524L29.5302 31.0159L26.7919 39.2122L23.1285 40.7082L26.8287 29.6338L16.8967 24.5516L20.5601 23.0556L27.7902 26.7549L30.3639 19.052L34.0273 17.556L30.4917 28.1369Z"
          fill="white"
        />
        <path d="M77.5088 26.3047L101.057 33.7966" stroke="white" strokeWidth="3" />
        <path d="M72.2646 42.7871L86.3938 47.2823" stroke="white" strokeWidth="3" />
        <path d="M74.8867 34.5469L98.4353 42.0388" stroke="white" strokeWidth="3" />
        <rect
          x="31.583"
          y="38.6641"
          width="44.9157"
          height="44.3666"
          rx="12"
          transform="rotate(-0.134233 31.583 38.6641)"
          fill="#3964FE"
        />
        <path
          d="M38.9521 73.0337C39.6129 71.7086 41.7113 66.0937 43.5113 61.1663C44.1607 59.3885 46.7484 59.3923 47.4591 61.1465C48.9728 64.8828 50.7969 68.6922 51.9988 69.1925C54.2946 70.1482 57.9854 59.3573 68.0064 70.1801"
          stroke="white"
          strokeWidth="3"
        />
        <circle
          cx="60.6157"
          cy="52.247"
          r="4.38794"
          transform="rotate(22.5996 60.6157 52.247)"
          fill="white"
        />
      </g>
      <defs>
        <clipPath id="vlDropOverlayClip">
          <rect width="115" height="84" fill="white" />
        </clipPath>
      </defs>
    </svg>
  );
}

/** DSH greyed cards with blocked badge illustration. */
function UploadDisabledIllustration() {
  return (
    <svg width="115" height="84" viewBox="0 0 115 84" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M29.6829 4.63701L11.0677 12.4368C4.95519 14.998 2.07624 22.0294 4.6374 28.1419L12.2285 46.259C14.7896 52.3715 21.8211 55.2505 27.9336 52.6893L46.5488 44.8895C52.6613 42.3283 55.5403 35.2969 52.9791 29.1844L45.388 11.0673C42.8269 4.9548 35.7954 2.07585 29.6829 4.63701Z"
        fill="#979DA6"
      />
      <path
        d="M30.4915 28.1375L40.8863 33.4569L37.223 34.9529L29.53 31.0165L26.7917 39.2128L23.1283 40.7088L26.8285 29.6344L16.8965 24.5522L20.5599 23.0562L27.79 26.7555L30.3637 19.0526L34.0271 17.5566L30.4915 28.1375Z"
        fill="white"
      />
      <path
        d="M107.496 19.2285L81.0381 10.9357C76.8221 9.61423 72.333 11.9607 71.0116 16.1768L60.6844 49.1246C59.363 53.3406 61.7095 57.8297 65.9255 59.1511L92.383 67.4439C96.599 68.7654 101.088 66.4189 102.41 62.2029L112.737 29.255C114.058 25.039 111.712 20.55 107.496 19.2285Z"
        fill="#979DA6"
      />
      <path d="M77.5088 26.3047L101.057 33.7967" stroke="white" strokeWidth="3" />
      <path d="M72.2646 42.7871L86.3938 47.2823" stroke="white" strokeWidth="3" />
      <path d="M74.8867 34.5469L98.4353 42.0388" stroke="white" strokeWidth="3" />
      <path
        d="M66.5798 30.1418L41.481 30.2006C33.5281 30.2193 27.0962 36.6815 27.1148 44.6343L27.172 69.0742C27.1907 77.0271 33.6529 83.459 41.6057 83.4404L66.7045 83.3816C74.6574 83.363 81.0894 76.9008 81.0707 68.9479L81.0135 44.5081C80.9949 36.5552 74.5327 30.1232 66.5798 30.1418Z"
        fill="#F59E0B"
      />
      <path
        d="M54 70.7969C61.732 70.7969 68 64.5289 68 56.7969C68 49.0649 61.732 42.7969 54 42.7969C46.268 42.7969 40 49.0649 40 56.7969C40 64.5289 46.268 70.7969 54 70.7969Z"
        stroke="white"
        strokeWidth="3.5"
      />
      <path d="M44 46.7969L64 66.7969" stroke="white" strokeWidth="3.5" strokeLinecap="round" />
    </svg>
  );
}

// Two workbooks in different departments often share both a filename and a size.
// Include enough parent folders to tell them apart on the existing second line.
function duplicateFileFolders(attachments: PromptAttachment[]) {
  const groups = new Map<string, PromptAttachment[]>();
  for (const item of attachments) {
    if (item.kind !== "file" || !item.path || item.isDirectory) continue;
    const group = groups.get(item.name) ?? [];
    group.push(item);
    groups.set(item.name, group);
  }
  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const folders = group.map((item) => item.path!.split(/[\\/]/).slice(0, -1));
    for (let depth = 1; ; depth++) {
      const tails = folders.map((parts) => parts.slice(-depth).join("/") || "/");
      if (new Set(tails).size === group.length || folders.every((parts) => parts.length <= depth)) {
        group.forEach((item, index) => {
          labels.set(item.id, tails[index]);
        });
        break;
      }
    }
  }
  return labels;
}

/** DSH horizontal attachment rail inside the composer card. */
export function ComposerAttachmentRail({
  roles,
  distinguishFiles,
  attachments,
  onRemove,
  onUpdateAttachment,
  onExpandPastedText,
  allowCorrection,
}: {
  attachments: PromptAttachment[];
  roles?: ReadonlyMap<string, "source" | "target">;
  distinguishFiles?: boolean;
  allowCorrection?: boolean;
  onRemove: (id: string) => void;
  onUpdateAttachment?: (id: string, next: PromptAttachment) => void;
  onExpandPastedText?: (att: PromptAttachment) => void;
}) {
  const { t: tr } = useT();
  const railRef = useRef<HTMLDivElement | null>(null);
  const countRef = useRef<number | null>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const [editingImageId, setEditingImageId] = useState<string | null>(null);
  const [previewPasted, setPreviewPasted] = useState<PromptAttachment | null>(null);
  const editingImageAtt = editingImageId
    ? (attachments.find((att) => att.id === editingImageId && att.kind === "image" && att.dataBase64) ?? null)
    : null;

  const updateEdges = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft < el.scrollWidth - el.clientWidth - 1;
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useLayoutEffect(() => {
    const grew = countRef.current !== null && attachments.length > countRef.current;
    countRef.current = attachments.length;
    const el = railRef.current;
    if (!el) return;
    if (grew) {
      el.scrollLeft = el.scrollWidth - el.clientWidth;
    }
    updateEdges();
  }, [attachments.length, updateEdges]);

  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    let disconnect = () => {};
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateEdges);
      observer.observe(el);
      disconnect = () => observer.disconnect();
    }
    const onWheel = (event: globalThis.WheelEvent) => {
      if (event.deltaY === 0) return;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const scale =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? WHEEL_LINE_PX
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? el.clientWidth
            : 1;
      event.preventDefault();
      el.scrollBy({
        left:
          event.deltaX !== 0
            ? event.deltaX * scale
            : Math.sign(event.deltaY) * Math.min(Math.abs(event.deltaY) * scale, 60),
        behavior: "auto",
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  }, [updateEdges]);

  const page = (direction: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(el.clientWidth - 64, 200), behavior: pageBehavior() });
  };

  const maybeRevokeRemovedPath = (removed: PromptAttachment) => {
    const targetPath = removed.path;
    if (!targetPath) return;
    const removedKey = removed.kind === "image" ? removed.id : matterSelectionKey(removed);
    const stillReferenced = attachments.some((other) => {
      const otherKey = other.kind === "image" ? other.id : matterSelectionKey(other);
      return otherKey !== removedKey && other.path === targetPath;
    });
    if (!stillReferenced) {
      void revokeTempAttachmentPathsSafe([targetPath]);
    }
  };

  if (attachments.length === 0) return null;
  const folders = distinguishFiles ? duplicateFileFolders(attachments) : undefined;

  return (
    <>
      <div className="vl-att-rail-wrap">
        {edges.left && (
          <button
            type="button"
            className="vl-att-arrow is-left"
            title={tr("cm.att.scrollLeft")}
            aria-label={tr("cm.att.scrollLeft")}
            onClick={() => page(-1)}
          >
            <ChevronLeft size={14} />
          </button>
        )}
        <div
          ref={railRef}
          className={`vl-att-rail${edges.left ? " is-fade-left" : ""}${edges.right ? " is-fade-right" : ""}`}
          role="group"
          aria-label={tr("cm.att.pendingAria")}
          onScroll={updateEdges}
        >
          {attachments.map((att) => {
            if (att.kind === "image" && att.dataBase64) {
              const src = `data:${att.mimeType || "image/png"};base64,${att.dataBase64}`;
              return (
                <div className="vl-att-item vl-att-image-item" key={att.id}>
                  <button
                    type="button"
                    className="vl-att-thumb"
                    title={tr("cm.att.clickAnnotateOrRedactTitle", { name: att.name })}
                    aria-label={tr("cm.att.clickAnnotateOrRedactAria", { name: att.name })}
                    onClick={() => setEditingImageId(att.id)}
                  >
                    <img src={src} alt={att.name} />
                  </button>
                  <button
                    type="button"
                    className="vl-att-remove"
                    title={tr("cm.att.removeImage", { name: att.name })}
                    aria-label={tr("cm.att.removeImage", { name: att.name })}
                    onClick={() => {
                      disposeImageAnnotateDraft(att.id);
                      maybeRevokeRemovedPath(att);
                      onRemove(att.id);
                    }}
                  >
                    <X size={11} strokeWidth={2.4} />
                  </button>
                </div>
              );
            }

            const cat = attachmentCategory(att);
            const displayTitle =
              att.kind === "loom_note" && !att.library
                ? matterCaption(att.name)
                : att.isDirectory
                  ? `${att.name}/`
                  : att.name;
            const tooltip =
              att.kind === "pasted_text"
                ? tr("cm.att.pastedTooltip", { name: att.name })
                : att.path || att.relativePath || att.name;
            const isPasted = att.kind === "pasted_text";
            const removeType = isPasted
              ? tr("cm.att.typePasted")
              : att.kind === "loom_note"
                ? tr("cm.att.typeLoomRef")
                : att.isDirectory
                  ? tr("cm.att.typeFolder")
                  : tr("cm.att.typeFile");
            const folder = folders?.get(att.id);
            const fileLabel = folder ? `${folder}/${att.name}` : att.name;
            const removeLabel = tr("cm.att.removeTyped", { type: removeType, name: fileLabel });
            const role = roles?.get(att.id);

            const cardContent = (
              <>
                <span className={`vl-att-file-icon is-${cat}`} aria-hidden="true">
                  <AttachmentTypeGlyph attachment={att} size={18} />
                </span>
                <span className="vl-att-file-body">
                  <span className="vl-att-file-name">{displayTitle}</span>
                  <span
                    className="vl-att-file-meta"
                    style={
                      // i18n-allow-cjk: backend/UI protocol sentinel on attachment.sourceLabel
                      att.kind === "loom_note" && att.sourceLabel === "可能含敏感信息"
                        ? { color: "var(--vl-warning-ink)", fontWeight: 600 }
                        : undefined
                    }
                  >
                    {att.nodeIds ? (
                      <MindMapBranchLabel reference={att} label={attachmentMetaText(att)} />
                    ) : folder ? (
                      `${folder} · ${attachmentMetaText(att)}`
                    ) : (
                      attachmentMetaText(att)
                    )}
                  </span>
                </span>
              </>
            );
            return (
              <div
                className={`vl-att-item vl-att-file-card${isPasted ? " is-clickable" : ""}`}
                key={matterSelectionKey(att)}
                title={tooltip}
                data-att-category={cat}
              >
                {isPasted ? (
                  <button
                    type="button"
                    aria-label={tooltip}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 10,
                      flex: 1,
                      minWidth: 0,
                      height: "100%",
                      textAlign: "left",
                    }}
                    onClick={() => setPreviewPasted(att)}
                  >
                    {cardContent}
                  </button>
                ) : (
                  cardContent
                )}
                {role && onUpdateAttachment && (
                  <ReplicationRole
                    name={fileLabel}
                    role={role}
                    onChange={(replicationRole) => onUpdateAttachment(att.id, { ...att, replicationRole })}
                  />
                )}
                <button
                  type="button"
                  className="vl-att-remove"
                  title={removeLabel}
                  aria-label={removeLabel}
                  onClick={(e) => {
                    e.stopPropagation();
                    maybeRevokeRemovedPath(att);
                    onRemove(matterSelectionKey(att));
                  }}
                >
                  <X size={11} strokeWidth={2.4} />
                </button>
              </div>
            );
          })}
        </div>
        {edges.right && (
          <button
            type="button"
            className="vl-att-arrow is-right"
            title={tr("cm.att.scrollRight")}
            aria-label={tr("cm.att.scrollRight")}
            onClick={() => page(1)}
          >
            <ChevronRight size={14} />
          </button>
        )}
      </div>

      {editingImageAtt && editingImageAtt.dataBase64 && (
        <ImageAnnotateLightbox
          mode="compose"
          src={`data:${editingImageAtt.mimeType || "image/png"};base64,${editingImageAtt.dataBase64}`}
          alt={editingImageAtt.name}
          attachmentId={editingImageAtt.id}
          mimeType={editingImageAtt.mimeType || "image/png"}
          hadLocalPath={Boolean(editingImageAtt.path)}
          onClose={() => setEditingImageId(null)}
          onSaveComposeEdit={(edited) => {
            const { updatedAttachment, revokedPath } = applyEditedImageToPromptAttachment(
              editingImageAtt,
              edited,
              attachments
            );
            onUpdateAttachment?.(editingImageAtt.id, updatedAttachment);
            if (revokedPath) {
              void revokeTempAttachmentPathsSafe([revokedPath]);
            }
          }}
        />
      )}
      <Dialog
        open={Boolean(previewPasted)}
        onOpenChange={(open) => {
          if (!open) setPreviewPasted(null);
        }}
      >
        {previewPasted && (
          <DialogContent
            size="lg"
            aria-modal="true"
            onEscapeKeyDown={(e) => {
              if (isImeComposing(e)) e.preventDefault();
            }}
          >
            <DialogHeader closeLabel={tr("cm.common.closePreview")}>
              <DialogTitle>{previewPasted.name}</DialogTitle>
              <DialogDescription>{attachmentMetaText(previewPasted)}</DialogDescription>
            </DialogHeader>
            <DialogBody>
              <pre className="vl-pasted-preview-body">{previewPasted.previewText ?? ""}</pre>
            </DialogBody>
            <DialogFooter>
              {onExpandPastedText && (
                <button
                  type="button"
                  className="vl-capsule-pill vl-capsule-neutral"
                  onClick={() => {
                    const target = previewPasted;
                    setPreviewPasted(null);
                    onExpandPastedText(target);
                  }}
                >
                  {tr("cm.att.expandToInput")}
                </button>
              )}
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary"
                onClick={() => setPreviewPasted(null)}
              >
                {tr("common.close")}
              </button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
