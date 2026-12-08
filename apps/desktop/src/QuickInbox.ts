import { createHash, randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, open, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import {
  extractSupportedWorkspaceFileText,
  sanitizeProjectDirName,
  sha256Hex,
} from "../../../packages/context-loom/src/Index.js";
import {
  createUniqueProjectFile,
  resolveProjectPath,
} from "../../../packages/shared/src/ProjectFiles.js";
import { writeStateJson } from "../../../packages/shared/src/StateFiles.js";
import type {
  LoomEvidenceRecord,
  LoomSenseDeltaItem,
  QuickInboxDayDetail,
  QuickInboxDaySummary,
  QuickInboxFileInput,
  QuickInboxImageInput,
  QuickInboxRecordedFile,
  QuickInboxSubmitInput,
  QuickInboxSubmitResult,
} from "../../../packages/shared/src/Types.js";
import { inferImageMimeType, MAX_CHAT_IMAGE_BYTES } from "./ChatAttachments.js";

const MAX_INBOX_IMAGES = 6;
const MAX_INBOX_FILES = 8;
const MAX_COPY_TO_PROJECT_BYTES = 50 * 1024 * 1024;
const MAX_PENDING_ITEMS = 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const inboxWriteLocks = new Map<string, Promise<unknown>>();

function serializeInbox<T>(key: string, op: () => Promise<T>): Promise<T> {
  const prev = inboxWriteLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(op);
  inboxWriteLocks.set(key, next);
  return next.finally(() => {
    if (inboxWriteLocks.get(key) === next) inboxWriteLocks.delete(key);
  });
}

function localDateStamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function localTimeStamp(now: Date): { hm: string; hms: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    hm: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    hms: `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
  };
}

function extFromImageMime(mimeType: string, fileName: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("gif")) return ".gif";
  const fromName = extname(fileName).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(fromName)) return fromName === ".jpeg" ? ".jpg" : fromName;
  return ".png";
}

function isInsideRoot(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) && rel !== "..";
}

export function resolveQuickInboxDir(dataDir: string, projectId: string): string {
  return join(resolve(dataDir), "inbox", sanitizeProjectDirName(projectId));
}

function resolveDayFilePath(inboxDir: string, date: string): string {
  if (!DATE_RE.test(date)) throw new Error("无效的日期格式");
  return join(inboxDir, `${date}.md`);
}

function pendingFilePath(inboxDir: string): string {
  return join(inboxDir, "pending.json");
}

async function readPendingItems(inboxDir: string): Promise<LoomSenseDeltaItem[]> {
  try {
    const raw = await readFile(pendingFilePath(inboxDir), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LoomSenseDeltaItem[]) : [];
  } catch {
    return [];
  }
}

async function writePendingItems(inboxDir: string, items: LoomSenseDeltaItem[]): Promise<void> {
  await mkdir(inboxDir, { recursive: true });
  await writeStateJson(pendingFilePath(inboxDir), items.slice(-MAX_PENDING_ITEMS));
}

async function saveClipboardImage(
  inboxDir: string,
  date: string,
  hms: string,
  entryId: string,
  idx: number,
  image: QuickInboxImageInput
): Promise<{ absPath: string; relToInbox: string; mimeType: string; name: string }> {
  const cleanB64 = image.dataBase64.replace(/^data:[^,]*;base64,/i, "").trim();
  const bytes = Buffer.from(cleanB64, "base64");
  if (!bytes.length || bytes.length > MAX_CHAT_IMAGE_BYTES) {
    throw new Error(`截图体积无效或超过 ${Math.round(MAX_CHAT_IMAGE_BYTES / 1024 / 1024)} MB`);
  }
  const ext = extFromImageMime(image.mimeType || "image/png", image.fileName || "screenshot.png");
  const assetsDir = join(inboxDir, "assets", date);
  await mkdir(assetsDir, { recursive: true });
  const fileName = `${hms}-${entryId.slice(4, 10)}-${idx + 1}${ext}`;
  const absPath = join(assetsDir, fileName);
  const handle = await open(absPath, "wx");
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  return {
    absPath,
    relToInbox: `assets/${date}/${fileName}`,
    mimeType: inferImageMimeType(absPath) || image.mimeType || "image/png",
    name: image.fileName?.trim() || fileName,
  };
}

async function processDroppedFile(
  fileInput: QuickInboxFileInput,
  realProjectRoot: string | null
): Promise<{
  record: QuickInboxRecordedFile;
  markdownLine: string;
  excerptBlock: string | null;
  imagePath: string | null;
}> {
  const rawPath = fileInput.path?.trim();
  if (!rawPath) throw new Error("文件路径不能为空");
  const realPath = await realpath(rawPath);
  const info = await stat(realPath);
  if (!info.isFile()) throw new Error(`仅支持收集文件，暂不支持目录：${basename(realPath)}`);

  const name = basename(realPath);
  const imageMime = inferImageMimeType(realPath);

  // Case A: File is already inside the current workspace directory -> keep in place, reference relatively.
  if (realProjectRoot && isInsideRoot(realPath, realProjectRoot)) {
    const rel = relative(realProjectRoot, realPath).split(sep).join("/");
    const text = imageMime ? null : await extractSupportedWorkspaceFileText(realPath).catch(() => null);
    return {
      record: {
        name,
        sourcePath: realPath,
        disposition: "project_in_place",
        projectRelativePath: rel,
        sizeBytes: info.size,
      },
      markdownLine: `- 项目内文件：\`${rel}\`（原地引用）`,
      excerptBlock: text ? `[项目内文件：${rel}]\n${text.slice(0, 2200)}` : null,
      imagePath: imageMime && info.size <= MAX_CHAT_IMAGE_BYTES ? realPath : null,
    };
  }

  // Compute fingerprint for external file reference
  const bytesForHash = info.size <= MAX_COPY_TO_PROJECT_BYTES ? await readFile(realPath) : null;
  const sha = bytesForHash ? createHash("sha256").update(bytesForHash).digest("hex").slice(0, 16) : undefined;
  const text = imageMime ? null : await extractSupportedWorkspaceFileText(realPath).catch(() => null);

  // Case B: External file with explicit user opt-in to copy into workspace directory
  if (fileInput.copyToProject) {
    if (!realProjectRoot) {
      throw new Error("当前未打开本地工作区，无法将文件复制入工作区（可切换为「留在原地」）");
    }
    if (!bytesForHash) {
      throw new Error(`文件「${name}」超过 ${Math.round(MAX_COPY_TO_PROJECT_BYTES / 1024 / 1024)} MB，无法自动复制到项目目录`);
    }
    const copiedAbs = await createUniqueProjectFile(realProjectRoot, name, bytesForHash);
    const copiedRel = relative(realProjectRoot, copiedAbs).split(sep).join("/");
    return {
      record: {
        name,
        sourcePath: realPath,
        disposition: "copied_to_project",
        projectRelativePath: copiedRel,
        sha256: sha,
        sizeBytes: info.size,
      },
      markdownLine: `- 已复制到项目目录：\`${copiedRel}\`（原路径：\`${realPath}\`）`,
      excerptBlock: text ? `[已入库项目文件：${copiedRel}]\n${text.slice(0, 2200)}` : null,
      imagePath: imageMime && info.size <= MAX_CHAT_IMAGE_BYTES ? copiedAbs : null,
    };
  }

  // Case C (Default): External local file stays in place — zero copy, zero project bloat!
  return {
    record: {
      name,
      sourcePath: realPath,
      disposition: "external_in_place",
      sha256: sha,
      sizeBytes: info.size,
    },
    markdownLine: `- 本地文件（留在原地）：\`${name}\` · 路径：\`${realPath}\`${sha ? ` · sha256:\`${sha}\`` : ""}`,
    excerptBlock: text ? `[本地文件（留在原地）：${name} | 路径：${realPath}]\n${text.slice(0, 2400)}` : null,
    imagePath: imageMime && info.size <= MAX_CHAT_IMAGE_BYTES ? realPath : null,
  };
}

export async function saveQuickInboxCapture(params: {
  dataDir: string;
  projectId: string;
  projectRoot?: string | null;
  input: QuickInboxSubmitInput;
  ownerPrincipal?: string | null;
  now?: Date;
}): Promise<{ result: QuickInboxSubmitResult; delta: LoomSenseDeltaItem }> {
  const { dataDir, projectId, projectRoot, input } = params;
  const trimmedText = (input.text ?? "").trim();
  const images = (input.images ?? []).slice(0, MAX_INBOX_IMAGES);
  const files = (input.files ?? []).slice(0, MAX_INBOX_FILES);
  const domainScope = input.domainScope === "personal" ? "personal" : "work";
  const domainLabel = domainScope === "personal" ? "个人" : "工作";

  if (!trimmedText && images.length === 0 && files.length === 0) {
    throw new Error("请输入想法、粘贴截图或拖入本地文件");
  }

  const realProjectRoot = projectRoot ? await resolveProjectPath(projectRoot, projectRoot) : null;
  const inboxDir = resolveQuickInboxDir(dataDir, projectId);

  return serializeInbox(inboxDir, async () => {
    const now = params.now ?? new Date();
    const date = localDateStamp(now);
    const { hm, hms } = localTimeStamp(now);
    const entryId = `cap_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const dayFile = resolveDayFilePath(inboxDir, date);
    await mkdir(inboxDir, { recursive: true });

    const savedImages: Array<{ absPath: string; relToInbox: string; mimeType: string; name: string }> = [];
    for (let i = 0; i < images.length; i++) {
      savedImages.push(await saveClipboardImage(inboxDir, date, hms, entryId, i, images[i]));
    }

    const recordedFiles: QuickInboxRecordedFile[] = [];
    const fileMdLines: string[] = [];
    const fileExcerpts: string[] = [];
    const imagePaths = savedImages.map((img) => img.absPath);

    for (const fileInput of files) {
      const processed = await processDroppedFile(fileInput, realProjectRoot);
      recordedFiles.push(processed.record);
      fileMdLines.push(processed.markdownLine);
      if (processed.excerptBlock) fileExcerpts.push(processed.excerptBlock);
      if (processed.imagePath) imagePaths.push(processed.imagePath);
    }

    // Build daily raw entry Markdown (never stored inside projectRoot!)
    const entryLines: string[] = [`### ${hm} · ${domainLabel} <!-- ${entryId} -->`, ""];
    if (trimmedText) {
      entryLines.push(trimmedText, "");
    }
    for (const img of savedImages) {
      entryLines.push(`![${img.name}](${img.relToInbox})`, "");
    }
    if (fileMdLines.length > 0) {
      entryLines.push(...fileMdLines, "");
    }

    const dayExists = await stat(dayFile).then((s) => s.isFile()).catch(() => false);
    const prefix = dayExists ? "\n" : `# ${date} 本地快速收集记录\n\n`;
    await appendFile(dayFile, `${prefix}${entryLines.join("\n")}`, "utf8");

    // Compose clean delta for silent background CoALA Loom fast cycle
    const excerptParts: string[] = [`[归属域：${domainLabel}][快速收集 · ${date} ${hm} · 原件：inbox/${date}.md#${entryId}]`];
    if (trimmedText) excerptParts.push(trimmedText);
    if (savedImages.length > 0) {
      excerptParts.push(
        `附带剪贴板截图 ${savedImages.length} 张（留存在本地收集库，未写入项目目录）：${savedImages.map((i) => i.name).join("、")}`
      );
    }
    if (recordedFiles.length > 0) {
      excerptParts.push(...fileMdLines);
    }
    if (fileExcerpts.length > 0) {
      excerptParts.push("", ...fileExcerpts);
    }

    const excerpt = excerptParts.join("\n").slice(0, 5800);
    const contentRevision = sha256Hex(JSON.stringify([entryId, domainScope, excerpt, imagePaths]));
    const delta: LoomSenseDeltaItem = {
      sourceKey: `quick_inbox:${date}:${entryId}`,
      sourceKind: "quick_inbox",
      sourceLocator: `inbox/${date}.md#${entryId}`,
      channelId: "quick_inbox",
      isolationKey: `quick_inbox:${date}:${entryId}`,
      eventAt: now.toISOString(),
      actorPrincipal: params.ownerPrincipal ?? "owner",
      isOwnerAction: true,
      excerpt,
      metadata: {
        entryId,
        date,
        domainScope,
        rawFilePath: dayFile,
        imagePaths,
        externalFilePaths: recordedFiles.filter((f) => f.disposition === "external_in_place").map((f) => f.sourcePath),
        projectFilePaths: recordedFiles
          .filter((f) => f.disposition === "project_in_place" || f.disposition === "copied_to_project")
          .map((f) => f.projectRelativePath!)
          .filter(Boolean),
        copiedProjectPaths: recordedFiles
          .filter((f) => f.disposition === "copied_to_project")
          .map((f) => f.projectRelativePath!)
          .filter(Boolean),
        contentRevision,
      },
    };

    const pending = await readPendingItems(inboxDir);
    pending.push(delta);
    await writePendingItems(inboxDir, pending);

    return {
      result: {
        ok: true,
        entryId,
        date,
        rawFilePath: dayFile,
        savedImages: savedImages.length,
        recordedFiles,
        distillQueued: true,
      },
      delta,
    };
  });
}

export async function listPendingQuickInboxDeltas(dataDir: string, projectId: string): Promise<LoomSenseDeltaItem[]> {
  const inboxDir = resolveQuickInboxDir(dataDir, projectId);
  return readPendingItems(inboxDir);
}

export async function ackPendingQuickInboxDeltas(
  dataDir: string,
  projectId: string,
  sourceKeys: string[]
): Promise<void> {
  if (!sourceKeys.length) return;
  const inboxDir = resolveQuickInboxDir(dataDir, projectId);
  const done = new Set(sourceKeys);
  await serializeInbox(inboxDir, async () => {
    const pending = await readPendingItems(inboxDir);
    const remaining = pending.filter((item) => !done.has(item.sourceKey));
    if (remaining.length !== pending.length) {
      await writePendingItems(inboxDir, remaining);
    }
  });
}

/** Load multimodal images attached to a quick_inbox evidence record for Stage 1 distillation. */
export async function loadQuickInboxEvidenceImages(
  dataDir: string,
  projectId: string,
  evidence: LoomEvidenceRecord
): Promise<Array<{ mimeType: string; dataBase64: string }>> {
  if (evidence.sourceKind !== "quick_inbox") return [];
  const rawPaths = evidence.metadata?.imagePaths;
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) return [];
  const inboxDir = resolveQuickInboxDir(dataDir, projectId);
  const realInboxDir = await realpath(inboxDir).catch(() => inboxDir);
  const results: Array<{ mimeType: string; dataBase64: string }> = [];
  for (const candidate of rawPaths.slice(0, 4)) {
    if (typeof candidate !== "string" || !candidate) continue;
    try {
      const real = await realpath(candidate);
      const info = await lstat(real);
      if (!info.isFile() || info.size === 0 || info.size > MAX_CHAT_IMAGE_BYTES) continue;
      // Allow images inside this space's local inbox or explicitly recorded external image path
      const mimeType = inferImageMimeType(real);
      if (!mimeType) continue;
      const inInbox = isInsideRoot(real, realInboxDir);
      const inRecorded = rawPaths.includes(candidate);
      if (!inInbox && !inRecorded) continue;
      const buf = await readFile(real);
      results.push({ mimeType, dataBase64: buf.toString("base64") });
    } catch {
      // ignore missing/deleted local image gracefully
    }
  }
  return results;
}

export async function listQuickInboxDays(dataDir: string, projectId: string): Promise<QuickInboxDaySummary[]> {
  const inboxDir = resolveQuickInboxDir(dataDir, projectId);
  let entries;
  try {
    entries = await readdir(inboxDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const days: QuickInboxDaySummary[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name)) continue;
    const filePath = join(inboxDir, entry.name);
    try {
      const [info, content] = await Promise.all([stat(filePath), readFile(filePath, "utf8")]);
      const count = (content.match(/^###\s+\d{2}:\d{2}\b/gm) ?? []).length || 1;
      days.push({
        date: entry.name.slice(0, 10),
        entryCount: count,
        sizeBytes: info.size,
        updatedAt: info.mtime.toISOString(),
        filePath,
      });
    } catch {
      // skip unreadable file
    }
  }
  return days.sort((a, b) => b.date.localeCompare(a.date));
}

export async function readQuickInboxDay(
  dataDir: string,
  projectId: string,
  date: string
): Promise<QuickInboxDayDetail | null> {
  const inboxDir = resolveQuickInboxDir(dataDir, projectId);
  const filePath = resolveDayFilePath(inboxDir, date);
  let markdown: string;
  try {
    markdown = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  const externalPaths = [...markdown.matchAll(/^- 本地文件（留在原地）：[^\n]*?·\s*路径：`([^`]+)`/gm)]
    .map((m) => m[1]!)
    .filter(Boolean);
  const assetRelPaths = [...markdown.matchAll(/!\[[^\]]*\]\((assets\/[^)]+)\)/g)].map((m) => m[1]!).filter(Boolean);
  const assetPaths = assetRelPaths.map((rel) => join(inboxDir, rel));
  return {
    date,
    filePath,
    markdown,
    externalPaths: [...new Set(externalPaths)],
    assetPaths: [...new Set(assetPaths)],
  };
}

export async function promoteQuickInboxDayToProject(params: {
  dataDir: string;
  projectId: string;
  projectRoot: string;
  date: string;
}): Promise<{ path: string; relativePath: string }> {
  const detail = await readQuickInboxDay(params.dataDir, params.projectId, params.date);
  if (!detail) throw new Error(`未找到 ${params.date} 的本地收集记录`);
  const safeRoot = await resolveProjectPath(params.projectRoot, params.projectRoot);
  const savedPath = await createUniqueProjectFile(safeRoot, `收集整理-${params.date}.md`, detail.markdown);
  return {
    path: savedPath,
    relativePath: relative(safeRoot, savedPath).split(sep).join("/"),
  };
}
