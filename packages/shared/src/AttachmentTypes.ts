import { t, type VeloomLocale } from "./I18nRuntime.js";
import { isImageMediaExt, isPreviewableMediaExt, isVideoMediaExt } from "./MediaPortals.js";

export type AttachmentKind =
  | "markdown"
  | "mindmap"
  | "chart"
  | "pdf"
  | "word"
  | "ppt"
  | "spreadsheet"
  | "html"
  | "code"
  | "image"
  | "video"
  | "text"
  | "archive"
  | "audio"
  | "other";

export type AttachmentPickerCategory =
  "all" | "markdown" | "mindmap" | "office" | "spreadsheet" | "code" | "media" | "other";

export const MARKDOWN_EXTS = new Set([".md", ".markdown"]);
export const PDF_EXTS = new Set([".pdf"]);
export const WORD_EXTS = new Set([".docx", ".doc"]);
export const PPT_EXTS = new Set([".pptx", ".ppt"]);
export const OFFICE_DOC_EXTS = new Set([...PDF_EXTS, ...WORD_EXTS, ...PPT_EXTS]);
export const SPREADSHEET_EXTS = new Set([".xlsx", ".xlsm", ".xls", ".csv", ".tsv"]);
export const EMAIL_EXTS = new Set([".eml"]);
export const HEIC_IMAGE_EXTS = new Set([".heic", ".heif"]);
export const HTML_EXTS = new Set([".html", ".htm"]);
export const PLAIN_TEXT_EXTS = new Set(["", ".txt", ".log", ".ini", ".conf", ".env"]);

export const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".jsonl",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".svg",
  ".xml",
  ".yml",
  ".yaml",
  ".toml",
  ".sql",
  ".graphql",
  ".prisma",
  ".sh",
  ".zsh",
  ".bash",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".cc",
  ".h",
  ".hpp",
  ".php",
  ".vue",
  ".svelte",
  ".rb",
  ".swift",
  ".kt",
  ".lock",
  ".proto",
  ".tf",
  ".hcl",
  ".dart",
  ".zig",
  ".lua",
  ".ex",
  ".exs",
  ".ps1",
  ".bat",
  ".cmd",
  ".gradle",
  ".cmake",
  ".properties",
  ".cfg",
  ".dockerfile",
  ".mk",
]);

export const ARCHIVE_EXTS = new Set([".zip", ".tar", ".gz", ".tgz", ".rar", ".7z"]);
export const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"]);

/** All text/code/markup extensions supported by Veloom's inline editor & draft review layer. */
export const TEXT_REVIEWABLE_EXTS = new Set([
  ...PLAIN_TEXT_EXTS,
  ...MARKDOWN_EXTS,
  ...HTML_EXTS,
  ...CODE_EXTS,
]);

export function extractLowerExt(nameOrPath: string): string {
  const clean = (nameOrPath || "").trim().split(/[?#]/)[0] || "";
  const base = clean.split(/[/\\]/).pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

export const MINDMAP_DEFAULT_EXT = ".vmap";

export function isMindMapFileName(nameOrPath: string): boolean {
  const clean = (nameOrPath || "").trim().split(/[?#]/)[0] || "";
  return clean.toLowerCase().endsWith(MINDMAP_DEFAULT_EXT);
}

export function stripMindMapExt(name: string): string {
  return name.replace(/\.vmap$/i, "");
}

export const CHART_DEFAULT_EXT = ".vchart";

export function isChartFileName(nameOrPath: string): boolean {
  const clean = (nameOrPath || "").trim().split(/[?#]/)[0] || "";
  return clean.toLowerCase().endsWith(CHART_DEFAULT_EXT);
}

export function stripChartExt(name: string): string {
  return name.replace(/\.vchart$/i, "");
}

export function isMarkdownExt(ext: string): boolean {
  return MARKDOWN_EXTS.has(ext.toLowerCase());
}

export function isOfficeDocExt(ext: string): boolean {
  return OFFICE_DOC_EXTS.has(ext.toLowerCase());
}

export function isSpreadsheetExt(ext: string): boolean {
  return SPREADSHEET_EXTS.has(ext.toLowerCase());
}

export function isArchiveExt(ext: string): boolean {
  return ext.toLowerCase() === ".zip";
}

export function isEmailFileExt(ext: string): boolean {
  return EMAIL_EXTS.has(ext.toLowerCase());
}

export function isHeicImageExt(ext: string): boolean {
  return HEIC_IMAGE_EXTS.has(ext.toLowerCase());
}

export function isHtmlExt(ext: string): boolean {
  return HTML_EXTS.has(ext.toLowerCase());
}

export function isCodeExt(ext: string): boolean {
  return CODE_EXTS.has(ext.toLowerCase());
}

export function isTextReviewableExt(ext: string): boolean {
  return TEXT_REVIEWABLE_EXTS.has(ext.toLowerCase());
}

const SENSITIVE_DRAFT_DIR_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);
const SENSITIVE_DRAFT_EXACT_NAMES = new Set([
  ".env",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".htpasswd",
  ".dockercfg",
  ".kubeconfig",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "secrets.json",
  "secrets.yml",
  "secrets.yaml",
]);
const SENSITIVE_DRAFT_EXTS = new Set([
  ".env",
  ".conf",
  ".ini",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
]);

/**
 * Pure browser-safe check identifying credential/config/key files whose contents must NEVER
 * be persisted to plaintext renderer caches (localStorage / IndexedDB drafts).
 */
export function isSensitiveDraftPath(filePathOrName: string | null | undefined): boolean {
  const raw = (filePathOrName || "").trim();
  if (!raw) return false;
  const normalized = raw.replaceAll("\\", "/").toLowerCase();
  if (normalized.includes("/.config/gh/") || normalized.includes("/library/keychains/")) {
    return true;
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((seg) => SENSITIVE_DRAFT_DIR_SEGMENTS.has(seg))) {
    return true;
  }
  const base = segments[segments.length - 1] ?? "";
  if (!base) return false;
  if (SENSITIVE_DRAFT_EXACT_NAMES.has(base)) return true;
  if (
    base.startsWith(".env.") ||
    base.startsWith("id_rsa.") ||
    base.startsWith("id_ed25519.") ||
    base.startsWith("id_ecdsa.") ||
    (base.startsWith("service-account") && base.endsWith(".json"))
  ) {
    return true;
  }
  const dot = base.lastIndexOf(".");
  if (dot >= 0 && SENSITIVE_DRAFT_EXTS.has(base.slice(dot))) {
    return true;
  }
  return false;
}

export function classifyAttachmentKind(nameOrPath: string): AttachmentKind {
  if (isMindMapFileName(nameOrPath)) return "mindmap";
  if (isChartFileName(nameOrPath)) return "chart";
  const ext = extractLowerExt(nameOrPath);
  if (isMarkdownExt(ext)) return "markdown";
  if (PDF_EXTS.has(ext)) return "pdf";
  if (WORD_EXTS.has(ext)) return "word";
  if (PPT_EXTS.has(ext)) return "ppt";
  if (isSpreadsheetExt(ext)) return "spreadsheet";
  if (isHtmlExt(ext)) return "html";
  if (ext === ".svg") return "code";
  if (isImageMediaExt(ext)) return "image";
  if (isVideoMediaExt(ext)) return "video";
  if (isCodeExt(ext)) return "code";
  if (ext && PLAIN_TEXT_EXTS.has(ext)) return "text";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "other";
}

export function classifyAttachmentPickerCategory(
  nameOrPath: string
): Exclude<AttachmentPickerCategory, "all"> {
  const kind = classifyAttachmentKind(nameOrPath);
  switch (kind) {
    case "markdown":
      return "markdown";
    case "mindmap":
      return "mindmap";
    case "pdf":
    case "word":
    case "ppt":
      return "office";
    case "spreadsheet":
    case "chart":
      return "spreadsheet";
    case "html":
    case "code":
      return "code";
    case "image":
    case "video":
      return "media";
    default:
      return "other";
  }
}

export function isPreviewableAttachment(nameOrPath: string): boolean {
  if (isMindMapFileName(nameOrPath)) return true;
  if (isChartFileName(nameOrPath)) return true;
  const ext = extractLowerExt(nameOrPath);
  return (
    isMarkdownExt(ext) ||
    isOfficeDocExt(ext) ||
    isSpreadsheetExt(ext) ||
    isArchiveExt(ext) ||
    isEmailFileExt(ext) ||
    isPreviewableMediaExt(ext) ||
    (ext !== "" && isTextReviewableExt(ext))
  );
}

const CODE_BADGE_BY_EXT: Record<string, string> = {
  ".ts": "TS",
  ".tsx": "TSX",
  ".mts": "TS",
  ".cts": "TS",
  ".js": "JS",
  ".jsx": "JSX",
  ".mjs": "JS",
  ".cjs": "JS",
  ".py": "PY",
  ".go": "GO",
  ".rs": "RS",
  ".java": "JAVA",
  ".json": "JSON",
  ".jsonc": "JSON",
  ".jsonl": "JSONL",
  ".css": "CSS",
  ".scss": "SCSS",
  ".sass": "SASS",
  ".less": "LESS",
  ".svg": "SVG",
  ".xml": "XML",
  ".yaml": "YAML",
  ".yml": "YAML",
  ".toml": "TOML",
  ".sql": "SQL",
  ".sh": "SH",
  ".zsh": "SH",
  ".bash": "SH",
  ".vue": "VUE",
  ".svelte": "SVELTE",
  ".php": "PHP",
  ".rb": "RB",
  ".swift": "SWIFT",
  ".kt": "KT",
  ".c": "C",
  ".cpp": "C++",
  ".cc": "C++",
  ".h": "H",
  ".hpp": "H++",
  ".graphql": "GQL",
  ".prisma": "PRISMA",
};

export function formatAttachmentKindLabel(nameOrPath: string, locale?: VeloomLocale): string {
  const kind = classifyAttachmentKind(nameOrPath);
  const ext = extractLowerExt(nameOrPath);
  switch (kind) {
    case "markdown":
      return "Markdown";
    case "mindmap":
      return t("rt.att.mindmap", undefined, locale);
    case "chart":
      return t("rt.att.chart", undefined, locale);
    case "pdf":
      return "PDF";
    case "word":
      return "Word";
    case "ppt":
      return "PPT";
    case "spreadsheet":
      if (ext === ".csv") return "CSV";
      if (ext === ".tsv") return "TSV";
      return "Excel";
    case "html":
      return "HTML";
    case "code":
      return CODE_BADGE_BY_EXT[ext] ?? t("rt.att.code", undefined, locale);
    case "image":
      return t("rt.att.image", undefined, locale);
    case "video":
      return t("rt.att.video", undefined, locale);
    case "text":
      return t("rt.att.text", undefined, locale);
    case "archive":
      return t("rt.att.archive", undefined, locale);
    case "audio":
      return t("rt.att.audio", undefined, locale);
    default:
      return ext ? ext.slice(1).toUpperCase().slice(0, 6) : t("rt.att.file", undefined, locale);
  }
}

export type FileLinkBadgeCategory =
  | "document"
  | "sheet"
  | "slides"
  | "mindmap"
  | "chart"
  | "image"
  | "video"
  | "audio"
  | "code"
  | "archive"
  | "file";

export type FileLinkBadgeTone = "blue" | "green" | "amber" | "purple" | "teal" | "neutral";

export interface FileLinkCategoryBadge {
  category: FileLinkBadgeCategory;
  label: string;
  tone: FileLinkBadgeTone;
}

const EXTRA_DOC_EXTS = new Set([".rtf", ".odt", ".pages"]);
const EXTRA_SHEET_EXTS = new Set([".xls", ".ods", ".numbers"]);
const EXTRA_SLIDES_EXTS = new Set([".key", ".odp"]);
const EXTRA_IMAGE_EXTS = new Set([".bmp", ".ico", ".tiff", ".tif"]);

/**
 * Coarse semantic category + color tone for inline Markdown file links:
 * groups sibling formats (e.g. docx/md/pdf/txt -> 文档, xlsx/csv/tsv -> 表格, png/webp/jpg -> 图片).
 */
export function formatFileLinkCategoryBadge(
  nameOrPath: string,
  locale?: VeloomLocale
): FileLinkCategoryBadge {
  const kind = classifyAttachmentKind(nameOrPath);
  const ext = extractLowerExt(nameOrPath);

  if (
    kind === "markdown" ||
    kind === "word" ||
    kind === "pdf" ||
    kind === "text" ||
    EXTRA_DOC_EXTS.has(ext)
  ) {
    return { category: "document", label: t("rt.att.document", undefined, locale), tone: "blue" };
  }
  if (kind === "spreadsheet" || EXTRA_SHEET_EXTS.has(ext)) {
    return { category: "sheet", label: t("rt.att.sheet", undefined, locale), tone: "green" };
  }
  if (kind === "ppt" || EXTRA_SLIDES_EXTS.has(ext)) {
    return { category: "slides", label: t("rt.att.slides", undefined, locale), tone: "amber" };
  }
  if (kind === "mindmap") {
    return { category: "mindmap", label: t("rt.att.mindmap", undefined, locale), tone: "purple" };
  }
  if (kind === "chart") {
    return { category: "chart", label: t("rt.att.chart", undefined, locale), tone: "teal" };
  }
  if (kind === "image" || EXTRA_IMAGE_EXTS.has(ext)) {
    return { category: "image", label: t("rt.att.image", undefined, locale), tone: "teal" };
  }
  if (kind === "video") {
    return { category: "video", label: t("rt.att.video", undefined, locale), tone: "purple" };
  }
  if (kind === "audio") {
    return { category: "audio", label: t("rt.att.audio", undefined, locale), tone: "amber" };
  }
  if (kind === "code" || kind === "html") {
    return { category: "code", label: t("rt.att.code", undefined, locale), tone: "neutral" };
  }
  if (kind === "archive") {
    return { category: "archive", label: t("rt.att.archive", undefined, locale), tone: "neutral" };
  }
  return { category: "file", label: t("rt.att.file", undefined, locale), tone: "neutral" };
}

export const ATTACHMENT_PICKER_CATEGORIES: ReadonlyArray<{
  id: AttachmentPickerCategory;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "markdown", label: "Markdown" },
  { id: "mindmap", label: "思维导图" },
  { id: "office", label: "PDF / Word / PPT" },
  { id: "spreadsheet", label: "Excel / CSV" },
  { id: "code", label: "HTML / 代码" },
  { id: "media", label: "图片 / 视频" },
  { id: "other", label: "其他文件" },
];
